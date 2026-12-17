import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { stat, writeFile, mkdir } from 'node:fs/promises';
import { resolveRuntimeExecutable } from '@openworkerai/harness-sdk';
import { preflight, flatten, organizeRoot, resolveInputDir } from './organize.mjs';
import { startService, runPass } from './agent.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const rendererUrl = pathToFileURL(join(here, 'renderer', 'index.html')).href;
try { process.loadEnvFile(join(here, '.env')); } catch { /* optional */ }
process.env.MAX_FILES ??= '20'; // default cap; set MAX_FILES=0 in .env for the 1500-file ceiling

let win, service, running = false, current = null;
const pending = new Map(); // interaction id -> resolve
const ask = msg => new Promise(resolve => { const id = randomUUID(); pending.set(id, resolve); send({ ...msg, id }); });
const cancelPending = () => { for (const resolve of pending.values()) resolve(null); pending.clear(); };
const send = msg => win?.webContents.send('organizer-event', msg);
const trusted = e => e.senderFrame?.url === rendererUrl;
const guard = fn => async (e, ...a) => { if (!trusted(e)) throw Error('Untrusted sender'); return fn(...a); };

async function validDir(input) {
  const dir = resolveInputDir(input, app.getPath('downloads'));
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw Error(`Not a directory: ${dir}`);
  return dir;
}

ipcMain.handle('default-dir', guard(async () => app.getPath('downloads')));
ipcMain.handle('choose-dir', guard(async () => {
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'], defaultPath: app.getPath('downloads') });
  return r.canceled ? null : r.filePaths[0];
}));
ipcMain.handle('preflight', guard(async input => { const dir = await validDir(input); return { dir, ...(await preflight(dir)) }; }));
ipcMain.handle('cancel', guard(async () => { cancelPending(); await current?.cancel().catch(() => {}); return true; }));
ipcMain.handle('respond', guard(async (id, value) => {
  const resolve = pending.get(String(id)); if (!resolve) return false;
  pending.delete(String(id)); resolve(value); return true; // closing the window never approves
}));
ipcMain.handle('organize', guard(async input => {
  if (running) throw Error('A run is already in progress');
  running = true;
  const moves = [];
  try {
    const dir = await validDir(input);
    const check = await preflight(dir);
    if (check.blockers.length) throw Error('Not safe to flatten:\n' + check.blockers.slice(0, 5).join('\n'));
    send({ type: 'phase', text: 'Step 1/2: flattening subfolders' });
    const flat = await flatten(dir, (from, to) => moves.push({ from, to }));
    send({ type: 'log', text: `Moved ${flat.moved} file(s) to the top level, removed ${flat.removedDirs} empty folder(s)` });
    send({ type: 'phase', text: 'Step 2/2: the agent is organizing files' });
    service ??= await startService({ stateDir: join(app.getPath('userData'), 'agent-state'),
      executable: app.isPackaged ? join(process.resourcesPath, 'openworker-harness.exe') : resolveRuntimeExecutable(),
      activity: i => { if (i.phase === 'moved') moves.push({ from: i.from, to: i.to }); } });
    const session = await service.openSession(dir);
    current = session;
    const calls = new Map();
    const ui = { event: item => {
      const kind = item.summary?.type ?? item.event.type; const d = item.event.data ?? {};
      if (kind === 'tool_started') { calls.set(d.call_id, d.name); send({ type: 'tool', id: d.call_id, name: d.name, args: d.arguments ?? {}, state: 'running' }); }
      else if (kind === 'tool_finished') send({ type: 'tool', id: item.summary.callId, state: 'done' });
    }, text: t => send({ type: 'text', text: t }),
      approve: async p => (await ask({ type: 'approval', tool: p.tool, arguments: p.arguments })) === true,
      ask: async q => {
        const answer = await ask({ type: 'question', question: q.question, options: q.options });
        if (typeof answer !== 'string' || !answer) throw Error('Question cancelled');
        return answer.slice(0, 300);
      } };
    const outcome = await organizeRoot(dir, msg => runPass(session, msg, ui), t => send({ type: 'log', text: t }));
    await mkdir(app.getPath('userData'), { recursive: true });
    const logFile = join(app.getPath('userData'), 'last-run-moves.json');
    await writeFile(logFile, JSON.stringify({ dir, flatten: flat, moves }, null, 1));
    send({ type: 'done', text: `Done. ${outcome.total} file(s) organized; ${outcome.fallbackMoved} placed in Other/ by fallback. Move log: ${logFile}` });
    return { ok: true };
  } catch (error) {
    send({ type: 'error', text: error.message });
    return { ok: false };
  } finally { cancelPending(); running = false; current = null; }
}));

app.whenReady().then(() => {
  const smoke = process.argv.includes('--smoke');
  win = new BrowserWindow({ width: 900, height: 700, show: !smoke, webPreferences: {
    preload: join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', e => e.preventDefault());
  win.loadFile(join(here, 'renderer', 'index.html'));
  if (smoke) win.webContents.once('did-finish-load', async () => {
    const r = await win.webContents.executeJavaScript(`(async()=>({btn:!!document.getElementById('organize'),
      dir: document.getElementById('dir').value, api: typeof window.organizer?.organize, node: typeof require}))()`);
    console.log('SMOKE', JSON.stringify(r)); app.exit(r.btn && r.api === 'function' && r.node === 'undefined' && r.dir ? 0 : 1);
  });
});
let quitting = false;
app.on('before-quit', e => { if (service && !quitting) { quitting = true; e.preventDefault(); service.shutdown().finally(() => app.quit()); } });
app.on('window-all-closed', () => app.quit());
