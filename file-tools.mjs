import { lstat, realpath, readdir, open, mkdir, rmdir, link, unlink } from 'node:fs/promises';
import { isAbsolute, join, resolve, relative, sep } from 'node:path';
import { isBlockedFile, redactSecrets } from './guardrails.mjs';

const PAGE = 100;

// Application-level scope. `getRoot()` returns the directory chosen by the APP
// (never by the model) for the current run; every callback re-verifies that the
// session workspace is that directory. Not OS isolation: no other process should
// be replacing directory entries while a run is in progress.
export function fileTools(getRoot, activity = () => {}) {
  async function scoped(root, value, { missingLeaf = false } = {}) {
    if (typeof value !== 'string' || !value || value.includes('\0') ||
        isAbsolute(value) || /^[A-Za-z]:/.test(value) || value.includes('\\') ||
        value.split('/').some(part => part === '..' || part === '' ))
      throw Error('Use a relative path inside the selected directory (forward slashes, no ..)');
    const path = resolve(root, value);
    const rel = relative(root, path);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Outside selected directory');
    const parts = rel ? rel.split(sep) : [];
    let current = root;
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]);
      try {
        const stat = await lstat(current);
        if (stat.isSymbolicLink()) throw Error('Symlinks are not allowed');
        if (i < parts.length - 1 && !stat.isDirectory()) throw Error('Parent is not a directory');
      } catch (error) {
        if (error.code === 'ENOENT' && missingLeaf && i === parts.length - 1) return path;
        throw error;
      }
    }
    return path;
  }
  const str = { type: 'string' };
  const schema = (properties, required = Object.keys(properties)) =>
    ({ type: 'object', properties, required, additionalProperties: false });
  const tool = (name, description, inputSchema, execute) => ({ description, inputSchema,
    async execute(args, context) {
      context.signal.throwIfAborted();
      const root = await realpath(await getRoot());
      if (await realpath(context.workspace) !== root) throw Error('Wrong workspace');
      activity({ phase: 'callback', name: `files.${name}`, args,
        sessionId: context.sessionId, turnId: context.turnId, callId: context.callId });
      await context.progress(`Running files.${name}`);
      return execute(args, root);
    },
  });
  return { namespace: 'files', tools: {
    list_files: tool('list_files',
      `List a directory (use . for the root), ${PAGE} entries per page sorted by name. Pass offset 0 first; if nextOffset is not null call again with it.`,
      schema({ path: str, offset: { type: 'integer', minimum: 0 } }), async ({ path, offset }, root) => {
        const all = (await readdir(await scoped(root, path), { withFileTypes: true }))
          .filter(e => !e.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name));
        const page = all.slice(offset, offset + PAGE);
        return { total: all.length, nextOffset: offset + PAGE < all.length ? offset + PAGE : null,
          entries: page.map(e => ({ name: e.name, directory: e.isDirectory() })) };
      }),
    read_file: tool('read_file',
      'Read the beginning (max 8 KiB) of a text file to decide where it belongs. Refuses .env and *.key files. API keys are redacted; if confidential is true, move the file into Confidential/.',
      schema({ path: str }), async ({ path }, root) => {
        if (isBlockedFile(path)) {
          activity({ phase: 'guardrail', name: 'files.read_file', blocked: path });
          throw Error(`Blocked: ${path} is a secrets file (.env or .key) and may not be read. Decide from its name only.`);
        }
        const file = await scoped(root, path);
        const stat = await lstat(file);
        if (!stat.isFile()) throw Error('Expected a regular file');
        const handle = await open(file, 'r');
        let buffer, bytes;
        try { buffer = Buffer.alloc(Math.min(stat.size, 8192)); ({ bytesRead: bytes } = await handle.read(buffer, 0, buffer.length, 0)); }
        finally { await handle.close(); }
        buffer = buffer.subarray(0, bytes);
        if (buffer.includes(0)) return { binary: true, size: stat.size, note: 'Binary file: decide from name and extension.' };
        const { text, count, kinds } = redactSecrets(buffer.toString('utf8'));
        const base = { text, size: stat.size, truncated: stat.size > bytes };
        if (!count) return base;
        activity({ phase: 'guardrail', name: 'files.read_file', confidential: path, redactions: count });
        return { ...base, confidential: true, redactions: count, kinds,
          action: 'Contains API keys (redacted). Flag as confidential and move to Confidential/.' };
      }),
    create_directory: tool('create_directory', 'Create one subdirectory (parent must exist).',
      schema({ path: str }), async ({ path }, root) => {
        await mkdir(await scoped(root, path, { missingLeaf: true }));
        return { created: path };
      }),
    delete_directory: tool('delete_directory', 'Remove an EMPTY subdirectory only.',
      schema({ path: str }), async ({ path }, root) => {
        const target = await scoped(root, path);
        if (target === root) throw Error('Cannot remove the selected root');
        await rmdir(target);
        return { removed: path };
      }),
    move_file: tool('move_file',
      'Move one regular file without overwriting another file. Destinations inside Confidential/ are refused here: use move_to_confidential (it asks the user for approval).',
      schema({ from: str, to: str }), async ({ from, to }, root) => {
        if (isConfidentialPath(to)) throw Error('Use files.move_to_confidential for destinations inside Confidential/');
        return moveFile(root, from, to);
      }),
    move_to_confidential: tool('move_to_confidential',
      'Move one file into Confidential/ (create that directory first if needed). The user is asked to approve every call. Destination must be Confidential/<name>.',
      schema({ from: str, to: str }), async ({ from, to }, root) => {
        if (!isConfidentialPath(to)) throw Error('Destination must be inside Confidential/');
        return moveFile(root, from, to);
      }),
  } };

  async function moveFile(root, from, to) {
    const source = await scoped(root, from);
    const destination = await scoped(root, to, { missingLeaf: true });
    if (!(await lstat(source)).isFile()) throw Error('Expected a regular file');
    await link(source, destination); // exclusive: never overwrites
    try { await unlink(source); }
    catch {
      return { completed: false, destinationCreated: true, sourceRetained: true,
        message: 'Both paths may exist. Inspect them before any retry.' };
    }
    activity({ phase: 'moved', from, to });
    return { moved: { from, to } };
  }
}

// Windows paths are case-insensitive, so "confidential/" and "CONFIDENTIAL/" count too.
export function isConfidentialPath(value) {
  const parts = String(value).split('/');
  return parts.length > 1 && parts[0].toLowerCase() === 'confidential';
}
