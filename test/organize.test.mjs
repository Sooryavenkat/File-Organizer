import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readdir, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preflight, flatten, organizeRoot, resolveInputDir } from '../organize.mjs';
import { fileTools } from '../file-tools.mjs';

const tmp = () => mkdtemp(join(tmpdir(), 'flat-'));
const ctxFor = ws => ({ signal: new AbortController().signal, workspace: ws, progress: async () => {}, sessionId: 's', turnId: 't', callId: 'c' });
async function tree() {
  const root = await tmp();
  await mkdir(join(root, 'a', 'b', 'c'), { recursive: true }); await mkdir(join(root, 'empty'));
  await writeFile(join(root, 'report.txt'), 'root');
  await writeFile(join(root, 'a', 'report.txt'), 'a');
  await writeFile(join(root, 'a', 'b', 'report.txt'), 'ab');
  await writeFile(join(root, 'a', 'b', 'c', 'deep.png'), 'png');
  return root;
}

test('flatten moves every nested file to the root, keeps clashes, removes all subdirs', async () => {
  const root = await tree();
  const info = await preflight(root);
  assert.deepEqual([info.files, info.nestedFiles, info.dirs, info.blockers.length], [4, 3, 4, 0]);
  const r = await flatten(root);
  assert.deepEqual(r, { moved: 3, removedDirs: 4 });
  const entries = await readdir(root, { withFileTypes: true });
  assert.ok(entries.every(e => e.isFile()));
  assert.deepEqual(entries.map(e => e.name).sort(), ['deep.png', 'report (2).txt', 'report (3).txt', 'report.txt']);
  assert.equal(await readFile(join(root, 'report.txt'), 'utf8'), 'root'); // original never overwritten
  await rm(root, { recursive: true });
});

test('preflight refuses code projects, links, and non-directories', async (t) => {
  const root = await tmp();
  await mkdir(join(root, 'proj', 'node_modules'), { recursive: true });
  assert.ok((await preflight(root)).blockers.some(b => /code project/.test(b)));
  const root2 = await tmp(); await writeFile(join(root2, 'package.json'), '{}');
  assert.ok((await preflight(root2)).blockers.length);
  assert.ok((await preflight(join(root, 'missing'))).blockers.includes('Not a directory'));
  const root3 = await tmp(); await mkdir(join(root3, 'd'));
  try { await symlink(join(root3, 'd'), join(root3, 'link'), 'junction'); assert.ok((await preflight(root3)).blockers.some(b => /Link/.test(b))); }
  catch { t.diagnostic('link creation not permitted; link case skipped'); }
});

test('organizeRoot loops, then falls back to Other/ so no file stays at the root', async () => {
  const root = await tmp();
  for (const n of ['a.txt', 'b.txt', 'c.png', 'd.pdf']) await writeFile(join(root, n), n);
  const { tools } = fileTools(() => root);
  const ctx = ctxFor(root); let passes = 0; const logs = [];
  const out = await organizeRoot(root, async () => {   // a "lazy agent": moves only one file per pass
    passes++; const left = (await readdir(root, { withFileTypes: true })).filter(e => e.isFile())[0];
    if (passes === 1) await tools.create_directory.execute({ path: 'Docs' }, ctx);
    await tools.move_file.execute({ from: left.name, to: `Docs/${left.name}` }, ctx);
  }, m => logs.push(m));
  assert.equal(out.remainingAtRoot, 0);
  assert.equal(out.fallbackMoved, 0);
  assert.equal(passes, 4);
  const root2 = await tmp(); await writeFile(join(root2, 'x.txt'), 'x'); await writeFile(join(root2, 'y.txt'), 'y');
  // an agent that never runs aborts the run instead of dumping everything into Other/
  await assert.rejects(organizeRoot(root2, async () => { throw Error('agent unavailable'); }), /could not run/);
  assert.deepEqual((await readdir(root2)).sort(), ['x.txt', 'y.txt']);
});

test('file tools: paginate, scope, binary, secrets', async () => {
  const root = await tmp();
  for (let i = 0; i < 130; i++) await writeFile(join(root, `f${String(i).padStart(3, '0')}.txt`), 'x');
  await writeFile(join(root, 'bin.dat'), Buffer.from([1, 0, 2])); await writeFile(join(root, '.env'), 'K=1');
  await writeFile(join(root, 'cfg.txt'), 'api_key = sk-FAKEdemo0123456789abcdefghij0123456789');
  const { tools } = fileTools(() => root); const ctx = ctxFor(root);
  const p1 = await tools.list_files.execute({ path: '.', offset: 0 }, ctx);
  assert.equal(p1.entries.length, 100); assert.equal(p1.nextOffset, 100); assert.equal(p1.total, 133);
  assert.equal((await tools.list_files.execute({ path: '.', offset: 100 }, ctx)).nextOffset, null);
  assert.equal((await tools.read_file.execute({ path: 'bin.dat' }, ctx)).binary, true);
  await assert.rejects(tools.read_file.execute({ path: '.env' }, ctx), /Blocked/);
  const r = await tools.read_file.execute({ path: 'cfg.txt' }, ctx);
  assert.equal(r.confidential, true); assert.ok(!r.text.includes('sk-FAKE'));
  await assert.rejects(tools.read_file.execute({ path: '../x' }, ctx), /relative path/);
  await assert.rejects(tools.move_file.execute({ from: 'f000.txt', to: '../out.txt' }, ctx), /relative path/);
  await assert.rejects(tools.list_files.execute({ path: '.', offset: 0 }, ctxFor(await tmp())), /Wrong workspace/);
});

test('input directory resolution', () => {
  assert.equal(resolveInputDir('', 'C:/D'), 'C:/D');
  assert.equal(resolveInputDir('Downloads/', 'C:/D'), 'C:/D');
  assert.ok(resolveInputDir('C:/x/y', 'C:/D').toLowerCase().includes('x'));
});

test('file cap blocks folders over the limit (counting subfolders) and is configurable', async () => {
  const { fileLimit } = await import('../organize.mjs');
  const root = await mkdtemp(join(tmpdir(), 'cap-'));
  await mkdir(join(root, 'sub'));
  for (let i = 0; i < 12; i++) await writeFile(join(root, i < 6 ? `a${i}.txt` : `sub/b${i}.txt`), 'x');
  assert.equal((await preflight(root, 20)).blockers.length, 0);
  assert.ok((await preflight(root, 10)).blockers.some(b => /More than 10 files/.test(b)));
  assert.equal(fileLimit('20'), 20); assert.equal(fileLimit('0'), 1500); assert.equal(fileLimit('abc'), 1500); assert.equal(fileLimit('999999'), 1500);
});
