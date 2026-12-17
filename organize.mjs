import { lstat, readdir, rmdir, link, unlink, mkdir, realpath } from 'node:fs/promises';
import { join, parse, resolve, sep } from 'node:path';
import { homedir } from 'node:os';

export const MAX_FILES = 1500;
export const PASS_LIMIT = 8;
const PROJECT_MARKERS = new Set(['.git', 'node_modules', 'package.json', 'pyproject.toml', 'Cargo.toml', 'pom.xml', '.claude']);

// Walks the tree WITHOUT following links. Returns what flatten would touch.
// maxFiles: user-configurable cap on the whole run (0/undefined = the hard ceiling).
export function fileLimit(value = process.env.MAX_FILES) {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_FILES) : MAX_FILES;
}

export async function preflight(root, maxFiles = fileLimit()) {
  const info = { files: 0, nestedFiles: 0, dirs: 0, blockers: [], maxFiles };
  const rootStat = await lstat(root).catch(() => null);
  if (!rootStat?.isDirectory()) return { ...info, blockers: ['Not a directory'] };
  const real = await realpath(root);
  if (parse(real).root === real || real === (await realpath(homedir())))
    return { ...info, blockers: ['Refusing to organize a drive root or your home folder'] };
  async function walk(dir, depth) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) { info.blockers.push(`Link/junction cannot be flattened safely: ${full}`); continue; }
      if (entry.isDirectory()) {
        info.dirs++;
        if (PROJECT_MARKERS.has(entry.name)) info.blockers.push(`Looks like a code project (contains "${entry.name}"): ${full}`);
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        info.files++; if (depth) info.nestedFiles++;
        if (depth === 0 && PROJECT_MARKERS.has(entry.name)) info.blockers.push(`Looks like a code project (has ${entry.name}): ${root}`);
        else if (depth && PROJECT_MARKERS.has(entry.name)) info.blockers.push(`Looks like a code project (has ${entry.name}): ${full}`);
      } else info.blockers.push(`Unsupported entry: ${full}`);
      if (info.files > maxFiles) { info.blockers.push(`More than ${maxFiles} files in this folder (limit ${maxFiles}; raise MAX_FILES in .env or pick a smaller folder)`); return; }
    }
  }
  await walk(root, 0);
  return info;
}

function uniqueName(name, taken) {
  if (!taken.has(name.toLowerCase())) return name;
  const { name: stem, ext } = parse(name);
  for (let n = 2; ; n++) { const c = `${stem} (${n})${ext}`; if (!taken.has(c.toLowerCase())) return c; }
}

// Step 1: move every file in subdirectories to the root (never overwriting; name
// clashes get " (2)" etc.), then delete the now-empty subdirectories deepest first.
export async function flatten(root, onMove = () => {}) {
  const taken = new Set((await readdir(root, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name.toLowerCase()));
  const dirs = []; const moves = [];
  async function walk(dir, depth) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { dirs.push(full); await walk(full, depth + 1); }
      else if (entry.isFile() && depth) moves.push(full);
      else if (!entry.isFile()) throw Error(`Cannot flatten unsupported entry: ${full}`);
    }
  }
  await walk(root, 0);
  for (const source of moves) {
    const name = uniqueName(parse(source).base, taken);
    taken.add(name.toLowerCase());
    const destination = join(root, name);
    await link(source, destination); // exclusive create
    await unlink(source);
    onMove(source, destination);
  }
  for (const dir of dirs.sort((a, b) => b.length - a.length)) await rmdir(dir); // throws if not empty
  return { moved: moves.length, removedDirs: dirs.length };
}

async function rootFiles(root) {
  return (await readdir(root, { withFileTypes: true })).filter(e => e.isFile()).map(e => e.name);
}

// Step 2 driver. `runPass(message)` asks the agent to continue; after each pass
// the app verifies the result. Anything still at the root after PASS_LIMIT is
// moved into Other/ by the app so that EVERY file ends up in a subfolder.
export async function organizeRoot(root, runPass, log = () => {}) {
  let left = await rootFiles(root);
  const total = left.length;
  for (let pass = 1; left.length && pass <= PASS_LIMIT; pass++) {
    log(`Pass ${pass}: ${left.length} file(s) still at the top level`);
    const names = left.slice(0, 400);
    const message = pass === 1
      ? `The folder now contains ${left.length} files at its top level and no subfolders. List it (all pages), inspect names and, when useful, contents, create suitable subfolders, and move EVERY file into one of them. Do not leave files at the top level.`
      : `${left.length} file(s) are still at the top level: ${JSON.stringify(names)}. Move each into a suitable subfolder (create one if needed).`;
    const before = left.length;
    let failure = null;
    try { await runPass(message); } catch (error) { failure = error; log(`Pass ${pass} ended early: ${error.message}`); if (error.fatal) throw error; }
    left = await rootFiles(root);
    // A failed pass that moved nothing means the agent never really ran (bad model id,
    // bad API key, quota...). Stop with an error instead of dumping everything into Other/.
    if (failure && left.length === before && pass === 1)
      throw Error(`The agent could not run (${failure.message}). Check MODEL_ID and your API key in .env, then restart. No files were put into Other/.`);
  }
  let fallback = 0;
  if (left.length) {
    log(`Moving ${left.length} remaining file(s) into Other/`);
    const other = join(root, 'Other');
    await mkdir(other, { recursive: true });
    const taken = new Set((await readdir(other)).map(n => n.toLowerCase()));
    for (const name of left) {
      const target = uniqueName(name, taken); taken.add(target.toLowerCase());
      await link(join(root, name), join(other, target)); await unlink(join(root, name)); fallback++;
    }
  }
  const remaining = await rootFiles(root);
  return { total, remainingAtRoot: remaining.length, fallbackMoved: fallback };
}

export function resolveInputDir(input, downloads) {
  const text = String(input ?? '').trim();
  if (!text || /^downloads[\\/]?$/i.test(text)) return downloads;
  return resolve(/^~[\\/]/.test(text) ? join(homedir(), text.slice(2)) : text);
}
