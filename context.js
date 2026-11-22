// A short project notes file (CLAUDE.md) that gives every new chat the right context for a few hundred tokens.
// Claude Code reads it at the start of each chat in that folder, with any account, so a new chat per task does not
// start blind. Pure logic (no VS Code), so it can be tested.

const MAX_LINES = 40;

/** What Claude is asked to write. It may only read; the extension shows the result for you to review and save. */
const prompt = () =>
  [
    'Look at this project (its README, package or build files, top-level folders, tests) using only the Read, Glob and Grep tools.',
    `Write a CLAUDE.md of at most ${MAX_LINES} lines that a new assistant can read in seconds, in plain Markdown, with these short sections:`,
    '## What this is (two lines)',
    '## Layout (the few folders and files that matter, one line each)',
    '## Run, test, build (exact commands)',
    '## Conventions that are not obvious from the code',
    '## Current focus (one placeholder line for the user to fill in)',
    '## Do not (things that would be a mistake here)',
    'Use only facts you saw in the files. If you are unsure of something, leave it out. No generic advice, no long lists, no secrets.',
    'Output only the Markdown, nothing before or after it.',
  ].join('\n');

/** The command line: read-only tools, a cheap model, nothing saved to the chat list. */
const args = ({ model = 'haiku' } = {}) => ['-p', prompt(), '--model', model, '--output-format', 'json', '--allowedTools', 'Read', 'Glob', 'Grep', '--no-session-persistence'];

/** Reads the output: { text } (fences removed, trimmed to a sensible size) or { error }. */
function parse(stdout) {
  let j;
  try {
    j = JSON.parse(String(stdout).trim().split('\n').filter(Boolean).pop());
  } catch {
    return { error: 'Claude returned something unreadable.' };
  }
  if (!j || typeof j !== 'object') return { error: 'Claude returned nothing.' };
  if (j.is_error || j.subtype === 'error') return { error: String(j.result || j.error || 'Claude could not read this project.').slice(0, 300) };
  let text = String(j.result || '').trim();
  const fenced = /^```(?:markdown|md)?\n([\s\S]*?)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  if (text.length < 120) return { error: 'The notes came back too short to be useful.' };
  const lines = text.split('\n');
  if (lines.length > MAX_LINES + 15) text = `${lines.slice(0, MAX_LINES + 15).join('\n')}\n`;
  return { text: `${text.trim()}\n` };
}

/** A rough token count (about four characters each): enough to show what a file costs in every chat. */
const estimateTokens = (text) => Math.ceil(String(text || '').length / 4);

/** How an existing notes file will cost: small is fine, big is paid for in every single chat. */
function assess(text) {
  const tokens = estimateTokens(text);
  const lines = String(text || '').split('\n').length;
  return { tokens, lines, long: tokens > 1500 || lines > 120 };
}

module.exports = { prompt, args, parse, estimateTokens, assess, MAX_LINES };
