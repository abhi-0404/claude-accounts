const test = require('node:test');
const assert = require('node:assert/strict');
const h = require('../handoff');

const NOW = Date.UTC(2026, 10, 14, 10, 0);
const H = 3600e3;
const acct = (key, weeklyPercent, resetH, extra = {}) => ({ key, label: key, signedIn: true, weeklyPercent, weeklyResetsAt: resetH == null ? null : new Date(NOW + resetH * H).toISOString(), sessionPercent: 0, sessionResetsAt: null, ...extra });

// ---------- the summary run ----------

test('the summary run resumes a copy of the chat, with no tools, and saves nothing', () => {
  const args = h.summaryArgs({ sessionId: 'abc-123' });
  assert.equal(args[0], '-p');
  assert.equal(args[args.indexOf('--resume') + 1], 'abc-123');
  for (const flag of ['--fork-session', '--no-session-persistence']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--model') + 1], 'haiku', 'the cheapest model by default');
  assert.equal(args[args.indexOf('--tools') + 1], '', 'no tools: it cannot change anything');
  assert.equal(args[args.indexOf('--output-format') + 1], 'json');
  assert.equal(h.summaryArgs({ sessionId: 'x', model: 'sonnet' })[h.summaryArgs({ sessionId: 'x', model: 'sonnet' }).indexOf('--model') + 1], 'sonnet');
});

test('the prompt asks for the sections a next assistant needs, short, and without environment noise', () => {
  const p = h.summaryPrompt();
  for (const s of ['Goal', 'Done so far', 'Decisions and why', 'Files and places', 'Current state', 'Next steps', 'Open questions']) assert.match(p, new RegExp(s), s);
  assert.match(p, /under 600 words/);
  assert.match(p, /Do not use any tools/);
  assert.match(p, /attribution rules/, 'generic tooling rules are not carried over');
  assert.doesNotMatch(p, /[\u2013\u2014]/, 'no long dashes');
});

test('the summary run output is read safely', () => {
  const good = 'x'.repeat(200);
  assert.equal(h.parseSummary(JSON.stringify({ result: good })).text, good);
  assert.equal(h.parseSummary(`noise line\n${JSON.stringify({ result: good })}\n`).text, good, 'the last line is the answer');
  assert.match(h.parseSummary(JSON.stringify({ is_error: true, result: 'Credit balance is too low' })).error, /Credit balance/);
  assert.match(h.parseSummary(JSON.stringify({ result: 'ok' })).error, /too short/);
  assert.match(h.parseSummary('not json').error, /unreadable/);
  assert.match(h.parseSummary('').error, /unreadable|nothing/);
  assert.match(h.parseSummary('null').error, /nothing/);
  const huge = h.parseSummary(JSON.stringify({ result: 'y'.repeat(h.MAX_SUMMARY_CHARS + 5000) })).text;
  assert.ok(huge.length < h.MAX_SUMMARY_CHARS + 50 && huge.endsWith('(shortened)'));
});

// ---------- the new chat ----------

test('the new chat starts from the summary itself, so the next account needs no file access', () => {
  const m = h.startMessage('## Goal\nBuild zap', { from: 'Work', title: 'Fix checkout', folder: 'C:\\code\\shop' });
  assert.match(m, /handed over from another Claude account \(Work\)/);
  assert.match(m, /"Fix checkout"/);
  assert.match(m, /Project folder: C:\\code\\shop/);
  assert.match(m, /--- Hand-off summary ---\n## Goal\nBuild zap\n--- End of summary ---/);
  assert.match(m, /Next steps/);
  assert.ok(!/\n{3,}/.test(m));
  assert.doesNotMatch(h.startMessage('s'.repeat(100)), /undefined|null/);
});

test('the saved copy has a plain name and a short header', () => {
  assert.equal(h.fileName('D--work-shop-api'), 'D--work-shop-api.md');
  assert.equal(h.fileName('C:\\code\\my project/..\\x'), 'C-code-my-project-..-x.md'.replace('..-', '..-'));
  assert.equal(h.fileName(''), 'chat.md');
  assert.ok(!/[\\/:]/.test(h.fileName('a/b\\c:d')));
  const t = h.fileText('## Goal', { from: 'Work', to: 'Studio', title: 'x --> y', at: new Date('2026-11-14T10:00:00Z') });
  assert.match(t, /^<!-- Hand-off written 2026-11-14T10:00:00.000Z by Work for Studio from the chat "x  y"\./);
  assert.ok(t.endsWith('## Goal\n'));
});

// ---------- which account next ----------

test('the account whose limit would expire soonest comes first, when it has room', () => {
  const list = [acct('far', 20, 96), acct('soon', 40, 20), acct('later', 10, 60), acct('active', 5, 10)];
  assert.deepEqual(h.rank(list, 'active', NOW).map((a) => a.key), ['soon', 'later', 'far']);
});

test('accounts with almost nothing left, out of limit, or signed out are not suggested first (or at all)', () => {
  const list = [acct('nearly', 95, 5), acct('full', 100, 5), acct('out', 20, 5, { sessionPercent: 100, sessionResetsAt: new Date(NOW + 2 * H).toISOString() }), acct('good', 30, 70), acct('signedout', 10, 5, { signedIn: false })];
  const r = h.rank(list, 'none', NOW).map((a) => a.key);
  assert.deepEqual(r, ['good', 'nearly'], 'room first, almost-empty last, full or signed out never');
});

test('a full session that has already reset does not count as full; unknown numbers do not break the ranking', () => {
  const ok = acct('reset', 20, 30, { sessionPercent: 100, sessionResetsAt: new Date(NOW - H).toISOString() });
  assert.deepEqual(h.rank([ok], 'x', NOW).map((a) => a.key), ['reset']);
  const odd = [acct('nodata', NaN, null), acct('b', 30, 10)];
  assert.doesNotThrow(() => h.rank(odd, 'x', NOW));
  assert.equal(h.rank(odd, 'x', NOW)[0].key, 'b');
  assert.deepEqual(h.rank([], 'x', NOW), []);
});
