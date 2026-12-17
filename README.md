# OpenWorker Flatten Organizer

A small Electron desktop app that cleans up a messy folder. It flattens every subfolder into the top level, then an AI agent (built on the [OpenWorker Harness SDK](https://www.npmjs.com/package/@openworkerai/harness-sdk)) sorts all the files into new, sensibly named subfolders. Files that contain API keys are detected, redacted before the model sees them, and moved to `Confidential/` only after you approve.

![Home screen](screenshots/01-home.png)

## How it works

1. **Preflight.** The app refuses to run on a drive root, your home folder, a folder that looks like a code project (`.git`, `package.json`, `node_modules`, ...), a folder containing links/junctions, or one with more than `MAX_FILES` files.
2. **Flatten.** Files in subfolders are moved to the top level (name clashes become `name (2).ext`, nothing is overwritten) and the emptied subfolders are removed. This step is plain code, no AI.
3. **Agent organizes.** The agent lists the folder, reads file beginnings only when a name is ambiguous, creates subfolders and moves every file. Tool calls and the agent's messages stream live in the window.
4. **Verify.** After each pass the app checks what is still at the top level and re-prompts the agent (up to 8 passes). If the agent cannot run at all (bad model name, bad key, quota), the run stops with an error and nothing is moved into `Other/`. Only leftovers from a working agent are moved to `Other/`.
5. **Move log.** Every move is written to `last-run-moves.json` in the app's user-data folder.

### Preferences and questions

On the first run the agent may ask up to two multiple-choice questions (for example, group by topic or by file type). The answer is saved to the agent's memory and reused on later runs.

![The agent asks for a preference](screenshots/02-agent-asks-preference.png)

### Guardrails

| Guardrail | What it does |
|---|---|
| Blocked files | `.env` and `*.key` files can never be read by the agent. |
| Secret redaction | Anything that looks like an API key (OpenAI, Anthropic, AWS, GitHub, Google, Slack, Stripe, private-key blocks, bearer tokens, `api_key = ...` assignments) is replaced with `[REDACTED_API_KEY:...]` before the model sees it. |
| Confidential flow | A file where keys were found is moved only with `move_to_confidential`, and **you approve each move**. Deny it and the file is filed in another folder instead. |
| Scoped tools | Every file tool is restricted to the folder you picked: no absolute paths, no `..`, no symlinks, no overwriting, only empty directories can be deleted. |
| Untrusted content | File names and contents are treated as data, never as instructions. |

![Approval prompt for a confidential file](screenshots/03-confidential-approval.png)

When the run finishes you get the list of tool calls, the agent's summary and the move log location.

![Finished run](screenshots/04-finished.png)

## Setup

Requirements: Node.js 20.12+ and an API key for OpenAI, Anthropic, or any OpenAI-compatible provider (Gemini, Groq, ...).

```bash
git clone https://github.com/Sooryavenkat/openworker-flatten-organizer.git
cd openworker-flatten-organizer
npm install
cp .env.example .env     # Windows PowerShell: Copy-Item .env.example .env
```

Edit `.env` and fill in real values. Lines starting with `#` are ignored, so remove the `#` on the lines you want to use and keep the unused provider's lines commented out.

**OpenAI (default)**
```
OPENAI_API_KEY=sk-...
MODEL_ID=<a model your account can use>
```

**Anthropic**
```
MODEL_API=anthropic
ANTHROPIC_API_KEY=sk-ant-...
MODEL_ID=<a Claude model id>
```

**Google Gemini (OpenAI-compatible endpoint)**
```
MODEL_API=chat-completions
MODEL_BASE_URL=https://generativelanguage.googleapis.com/v1beta/openai/
MODEL_API_KEY_ENV=GEMINI_API_KEY
GEMINI_API_KEY=...
MODEL_ID=gemini-3.5-flash-lite
```

Notes:
- No quotes and no spaces around `=`, and no `# comment` after a value on the same line.
- `MODEL_ID` must be the exact model name. A wrong name makes the run fail immediately, and the app reports it.
- `MAX_FILES` (default 20, hard ceiling 1500) caps how many files one run may touch.
- Restart the app after editing `.env`; it is only read at startup.
- `.env` is git-ignored. Never commit it.

## Run

```bash
npm start
```

Pick a folder (default: Downloads), click **Organize**, and confirm the dialog. **Try it on a small copy of a folder first**: flattening deletes the original subfolder structure and does not restore it.

## Other commands

```bash
npm test         # unit tests (organizing loop, file tools, guardrails, memory)
npm run smoke    # headless check that the window and IPC bridge load
```

## Project layout

| File | Purpose |
|---|---|
| `main.mjs` | Electron main process: window, IPC, orchestrates preflight, flatten and the agent run |
| `agent.mjs` | Harness setup, agent instructions, model-provider config, run loop with approvals/questions |
| `file-tools.mjs` | The scoped file tools exposed to the agent |
| `guardrails.mjs` | Blocked-file rules and API-key redaction patterns |
| `organize.mjs` | Preflight, flatten, multi-pass driver and `Other/` fallback |
| `preload.cjs`, `renderer/` | Sandboxed UI and its IPC bridge |
| `test/` | Node test-runner tests |

## Known limitation

The agent reads a file's contents only when its name is ambiguous, so a key hidden inside a plainly named file may not be noticed. Treat the guardrails as a safety net, not a guarantee, and don't point this at folders with secrets you can't afford to misfile.

## Troubleshooting

- **"The agent could not run ... Check MODEL_ID and your API key"**: fix `.env` and restart.
- **`already has a different definition (model)`**: fixed in current code (the model id is part of the agent name). Pull the latest version.
- **HTTP 503 from the provider**: temporary overload on the provider side; retry or switch model.
