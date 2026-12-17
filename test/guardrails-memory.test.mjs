import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileTools, isConfidentialPath } from '../file-tools.mjs';
import { runPass, INSTRUCTIONS, MEMORY_SCOPE } from '../agent.mjs';

const ctx = ws => ({ signal: new AbortController().signal, workspace: ws, progress: async () => {}, sessionId: 's', turnId: 't', callId: 'c' });

test('Confidential/ destinations are only reachable through the approval-gated tool', async () => {
  const root = await mkdtemp(join(tmpdir(), 'conf-'));
  await writeFile(join(root, 'cfg.txt'), 'x'); await writeFile(join(root, 'b.txt'), 'x');
  const { tools } = fileTools(() => root); const c = ctx(root);
  await tools.create_directory.execute({ path: 'Confidential' }, c);
  for (const to of ['Confidential/cfg.txt', 'confidential/cfg.txt', 'CONFIDENTIAL/cfg.txt'])
    await assert.rejects(tools.move_file.execute({ from: 'cfg.txt', to }, c), /move_to_confidential/);
  await assert.rejects(tools.move_to_confidential.execute({ from: 'cfg.txt', to: 'Docs/cfg.txt' }, c), /inside Confidential/);
  await tools.move_to_confidential.execute({ from: 'cfg.txt', to: 'Confidential/cfg.txt' }, c);
  assert.deepEqual(await readdir(join(root, 'Confidential')), ['cfg.txt']);
  assert.ok(isConfidentialPath('Confidential/a') && !isConfidentialPath('Confidential') && !isConfidentialPath('Docs/Confidential/a'));
});

test('instructions carry the guardrail and memory rules', () => {
  for (const re of [/\.env or \*\.key/, /confidential: true/, /move_to_confidential/, /memory_search/, /organize-pref/,
    /at most 2 multiple-choice/, /do NOT ask the user again/, /sensible default/, /memory_remember/, /Never save API keys/])
    assert.match(INSTRUCTIONS, re);
  assert.match(MEMORY_SCOPE, /^[\w:./-]{1,128}$/);
});

function fakeSession(script) { // script: list of { interruptions } then final
  const answers = []; let step = 0;
  const mk = () => { const cur = script[step++]; return Object.assign((async function* () {})(), {
    result: async () => cur, checkpoint: () => ({}) }); };
  return { answers,
    send: async () => ({ events: () => mk() }),
    respond: async (p, r) => { answers.push([p.kind, r]); },
    resumeStreamed: async () => mk(), cancel: async () => {} };
}

test('runPass routes questions and approvals to the user and resumes', async () => {
  const s = fakeSession([
    { status: 'interrupted', interruptions: [{ kind: 'question', question: 'Group by?', options: ['Topic', 'Type'] }] },
    { status: 'interrupted', interruptions: [{ kind: 'approval', tool: 'files.move_to_confidential', arguments: { from: 'a', to: 'Confidential/a' } }] },
    { status: 'completed', finalOutput: 'ok', interruptions: [] }]);
  const seen = [];
  const r = await runPass(s, 'go', {
    ask: async q => { seen.push(q.question); return q.options[1]; },
    approve: async p => { seen.push(p.tool); return false; } });
  assert.equal(r.status, 'completed');
  assert.deepEqual(seen, ['Group by?', 'files.move_to_confidential']);
  assert.deepEqual(s.answers, [['question', { answer: 'Type' }], ['approval', { decision: 'deny' }]]);
});

test('provider config: Gemini/Groq via chat-completions, validated', async () => {
  const { PROVIDER_ENV } = await import('../agent.mjs');
  assert.equal(PROVIDER_ENV({}).api, 'responses');
  assert.equal(PROVIDER_ENV({ MODEL_API: 'anthropic' }).apiKeyEnv, 'ANTHROPIC_API_KEY');
  const g = PROVIDER_ENV({ MODEL_API: 'chat-completions', MODEL_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/', MODEL_API_KEY_ENV: 'GEMINI_API_KEY' });
  assert.deepEqual([g.api, g.apiKeyEnv], ['chat-completions', 'GEMINI_API_KEY']);
  assert.throws(() => PROVIDER_ENV({ MODEL_API: 'chat-completions', MODEL_BASE_URL: 'http://x', MODEL_API_KEY_ENV: 'K' }), /https/);
  assert.throws(() => PROVIDER_ENV({ MODEL_API: 'chat-completions', MODEL_BASE_URL: 'https://x', MODEL_API_KEY_ENV: 'sk-realkey123' }), /NAME of the variable/);
});
