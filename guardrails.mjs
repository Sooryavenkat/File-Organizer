import { basename } from 'node:path';

// Files whose contents must never be read by the agent.
export function isBlockedFile(path) {
  const name = basename(path).toLowerCase();
  return name === '.env' || name.endsWith('.key');
}

// [label, regex, capture-group-to-redact (0 = whole match)]
const PATTERNS = [
  ['anthropic', /sk-ant-[A-Za-z0-9_-]{20,}/g, 0],
  ['openai', /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, 0],
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, 0],
  ['github', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g, 0],
  ['google', /\bAIza[0-9A-Za-z_-]{35}\b/g, 0],
  ['slack', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, 0],
  ['stripe', /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}/g, 0],
  ['private-key-block', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, 0],
  ['bearer-token', /\bBearer\s+([A-Za-z0-9._~+\/-]{20,}=*)/g, 1],
  // key = value / "key": "value" assignments with a long secret-looking value
  ['generic-assignment',
    /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret)["']?\s*[:=]\s*["']?([A-Za-z0-9_\-./+=]{16,})/gi, 1],
];

// Returns { text, count, kinds }. Every match is replaced before the LLM sees it.
export function redactSecrets(text) {
  let count = 0;
  const kinds = new Set();
  for (const [label, re, group] of PATTERNS) {
    text = text.replace(re, (...m) => {
      count++; kinds.add(label);
      const mark = `[REDACTED_API_KEY:${label}]`;
      if (!group) return mark;
      return m[0].replace(m[group], mark);
    });
  }
  return { text, count, kinds: [...kinds] };
}
