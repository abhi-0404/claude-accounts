// Handing a chat to another account without moving its whole history. Pure logic (no VS Code), so it can be tested.
//
// A full chat cannot move cheaply: Claude ties a chat's saved thinking and its cache to the organization of the
// account that wrote it, so another organization's account must re-read every message (that is a lot of tokens
// for a long chat). A hand-off instead carries a short summary: the account that knows the chat writes it (cheap
// model, forked, nothing saved), and the next account starts a fresh chat from it.

const MAX_SUMMARY_CHARS = 12000;

/** What Claude is asked to write. Only text comes back: no tools, nothing is changed. */
const summaryPrompt = () =>
  [
    'Write a hand-off summary of this conversation so that a different assistant, with no memory of it, can continue the work.',
    'Use these short sections, in plain Markdown, and keep the whole thing under 600 words:',
    '## Goal',
    '## Done so far',
    '## Decisions and why',
    '## Files and places involved (paths)',
    '## Current state',
    '## Next steps (in order)',
    '## Open questions and gotchas',
    'Be specific: names, paths, commands, numbers. Leave out chit-chat and anything not needed to continue.',
    'Leave out environment and tooling details (shell, scratchpad folders, commit-message or attribution rules, tool lists) unless the work itself is about them.',
    'Do not use any tools. Output only the summary.',
  ].join('\n');

/** The command line for the summary run: resume the chat in a copy, no tools, nothing saved to the chat list. */
function summaryArgs({ sessionId, model = 'haiku' }) {
  return ['-p', summaryPrompt(), '--resume', sessionId, '--fork-session', '--no-session-persistence', '--model', model, '--output-format', 'json', '--tools', ''];
}

/** Reads the JSON the summary run prints: { text } or { error }. */
function parseSummary(stdout) {
  let j;
  try {
    j = JSON.parse(String(stdout).trim().split('\n').filter(Boolean).pop());
  } catch {
    return { error: 'Claude returned something unreadable.' };
  }
  if (!j || typeof j !== 'object') return { error: 'Claude returned nothing.' };
  if (j.is_error || j.subtype === 'error') return { error: String(j.result || j.error || 'Claude could not summarise this chat.').slice(0, 300) };
  const text = String(j.result || '').trim();
  if (text.length < 80) return { error: 'The summary came back too short to be useful.' };
  return { text: text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS)}\n\n(shortened)` : text };
}

/** The first message of the new chat: the summary itself, so the next account needs no file access. */
function startMessage(summary, { from, title, folder } = {}) {
  return [
    `This work was handed over from another Claude account${from ? ` (${from})` : ''}. You have no memory of the earlier chat${title ? ` "${title}"` : ''}; this summary replaces it.`,
    folder ? `Project folder: ${folder}` : '',
    '',
    '--- Hand-off summary ---',
    summary,
    '--- End of summary ---',
    '',
    'Check the files the summary mentions before you rely on it, then continue from "Next steps". Ask me if anything is unclear.',
  ]
    .filter((l) => l !== undefined)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
}

/** The saved copy of a summary: a plain file name from a project key. */
const fileName = (key) => `${String(key || 'chat').replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'chat'}.md`;

/** The saved file: a small header, then the summary. */
const fileText = (summary, { from, to, title, at = new Date() } = {}) =>
  `<!-- Hand-off written ${at.toISOString()}${from ? ` by ${from}` : ''}${to ? ` for ${to}` : ''}${title ? ` from the chat "${title.replace(/-->/g, '')}"` : ''}. Replaced by the next hand-off of this project. -->\n\n${summary}\n`;

/**
 * Which accounts to offer, best first. accounts: [{ key, label, signedIn, weeklyPercent, weeklyResetsAt,
 * sessionPercent, sessionResetsAt }]. An account whose limit would otherwise expire unused comes first:
 * the weekly reset that is soonest, among accounts with at least 10% of the week left and room in the
 * current session. Accounts that are out of limit or signed out are left out.
 */
function rank(accounts, activeKey, now = Date.now()) {
  const reset = (a) => (a.weeklyResetsAt ? Date.parse(a.weeklyResetsAt) : Infinity);
  const sessionFull = (a) => a.sessionPercent >= 100 && a.sessionResetsAt && Date.parse(a.sessionResetsAt) > now;
  return accounts
    .filter((a) => a.key !== activeKey && a.signedIn && !(a.weeklyPercent >= 100) && !sessionFull(a))
    .map((a) => ({ ...a, left: 100 - (Number.isFinite(a.weeklyPercent) ? a.weeklyPercent : 0), at: reset(a) }))
    .sort((x, y) => Number(y.left >= 10) - Number(x.left >= 10) || x.at - y.at || y.left - x.left);
}

module.exports = { summaryPrompt, summaryArgs, parseSummary, startMessage, fileName, fileText, rank, MAX_SUMMARY_CHARS };
