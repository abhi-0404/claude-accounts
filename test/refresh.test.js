const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const refresh = require('../refresh');

const T = 1_000_000_000_000;
const accs = (...ks) => ks.map((key) => ({ key }));

test('friendlyReason maps the errors Claude and this extension give', () => {
  const code = (m) => refresh.friendlyReason(m).code;
  assert.equal(code('Claude has no usage numbers right now'), 'nonumbers');
  assert.equal(code('Claude did not answer in time'), 'timeout');
  assert.equal(code('could not start Claude (spawn claude ENOENT)'), 'start');
  assert.equal(code('Claude stopped'), 'start');
  assert.equal(code('Not logged in. Please run /login'), 'signin');
  assert.equal(code('OAuth token has expired'), 'signin');
  assert.equal(code('Request failed with status 401 Unauthorized'), 'signin');
  assert.equal(code('invalid_grant: refresh token refused'), 'signin');
  assert.equal(code('max tokens exceeded'), 'unknown', 'a token limit is not a sign-in problem');
  assert.equal(code('context window: 200000 tokens is too long'), 'unknown');
  assert.equal(code('429 rate_limit_error'), 'rate');
  assert.equal(code('Too many requests'), 'rate');
  const odd = refresh.friendlyReason('boom: 17');
  assert.deepEqual([odd.code, odd.text, odd.raw], ['unknown', 'Unknown error', 'boom: 17']);
  assert.equal(refresh.friendlyReason(undefined).code, 'unknown');
  for (const m of ['x', 'Claude did not answer in time', 'Claude has no usage numbers right now']) {
    const r = refresh.friendlyReason(m);
    assert.doesNotMatch(r.text + r.short, /[\u2013\u2014]/);
  }
});

test('order: the shown account, then the one in use, then the oldest numbers first', () => {
  const seen = { a: T - 50, b: T - 500, c: T - 5000, d: T - 100 };
  const r = refresh.order(accs('a', 'b', 'c', 'd'), { selected: 'd', active: 'b', now: T, info: (k) => ({ fetchedAt: seen[k] }) });
  assert.deepEqual(r.items, ['d', 'b', 'c', 'a']);
  assert.deepEqual(r.skipped, []);
});

test('order: oldest uses the later of the usage time and the last good check; a failed check says nothing', () => {
  const info = { a: { fetchedAt: T - 9000, checkedAt: T - 100 * 1000 }, b: { fetchedAt: T - 90 * 1000, error: 'x', checkedAt: T - 1000 }, c: { fetchedAt: 0 } };
  const r = refresh.order(accs('a', 'b', 'c'), { now: T, info: (k) => info[k] });
  assert.deepEqual(r.items, ['c', 'b', 'a'], 'never seen first, then the oldest');
});

test('order: ties keep the list order; accounts checked in the last 15 s are skipped and counted', () => {
  const info = { a: { checkedAt: T - 5000 }, b: { checkedAt: T - 20000 }, c: { checkedAt: T - 3000, error: 'failed' }, d: {} };
  const r = refresh.order(accs('a', 'b', 'c', 'd'), { now: T, info: (k) => info[k] });
  assert.deepEqual(r.skipped, ['a']);
  assert.deepEqual(r.items, ['c', 'd', 'b'], 'never seen first (list order), then the oldest');
  assert.deepEqual(refresh.order(accs('x', 'y'), { now: T }).items, ['x', 'y']);
  assert.deepEqual(refresh.order(accs('a'), { now: T, freshMs: 0, info: () => ({ checkedAt: T - 1 }) }).items, ['a'], 'freshMs 0 asks everything');
});

test('progressText', () => {
  assert.equal(refresh.progressText(new refresh.Run({ items: ['a', 'b', 'c'], skipped: ['d'] })), '1/4');
  assert.equal(refresh.progressText(null), '');
});

test('summaryText: all done, some failed, grouped reasons, stopped', () => {
  const s = refresh.summaryText;
  assert.equal(s({ total: 10 }), 'All 10 accounts refreshed');
  assert.equal(s({ total: 1 }), '1 account refreshed');
  assert.equal(s({ total: 10, failed: [{ label: 'Riya', short: 'Claude gave no numbers' }] }), '9 of 10 refreshed. Riya failed: Claude gave no numbers');
  assert.equal(s({ total: 10, failed: [{ label: 'A', short: 'timed out' }, { label: 'B', short: 'timed out' }] }), '8 of 10 refreshed. A and B failed: timed out');
  assert.equal(s({ total: 10, failed: [{ label: 'A', short: 'timed out' }, { label: 'B', short: 'not signed in' }] }), '8 of 10 refreshed. A failed: timed out; B failed: not signed in');
  assert.match(s({ total: 12, failed: ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label, short: 'timed out' })) }), /A, B and 3 more failed: timed out/);
  assert.equal(s({ total: 10, stopped: true, left: 6 }), 'Stopped. 4 of 10 refreshed');
  assert.equal(s({ total: 10, notAsked: [{ short: 'idle' }, { short: 'idle' }] }), '8 of 10 refreshed, 2 idle not asked');
  assert.equal(s({ total: 10, notAsked: [{ short: 'idle' }, { short: 'busy' }], failed: [{ label: 'Riya', short: 'timed out' }] }), '7 of 10 refreshed, 1 idle not asked, 1 busy not asked. Riya failed: timed out');
  assert.equal(s({ total: 3, notAsked: [{ short: 'already checking' }] }), '2 of 3 refreshed, 1 already checking');
  assert.equal(s({ total: 4, stopped: true, left: 1, notAsked: [{ short: 'idle' }] }), 'Stopped. 2 of 4 refreshed, 1 idle not asked');
  assert.doesNotMatch(s({ total: 10, stopped: true, left: 6, failed: [{ label: 'A', short: 'x' }] }), /[\u2013\u2014]/);
});

test('Run: workers take the queue in order, settle marks ok or failed, and the summary follows', () => {
  const run = new refresh.Run({ manual: true, items: ['a', 'b', 'c'], skipped: ['s'], now: T });
  assert.equal(run.total, 4);
  assert.equal(run.done, 1);
  assert.equal(run.next(), 'a');
  assert.equal(run.next(), 'b');
  assert.deepEqual([...run.current], ['a', 'b']);
  run.settle('a', null, T + 1);
  run.settle('b', 'Claude has no usage numbers right now');
  assert.equal(run.done, 3);
  assert.equal(run.next(), 'c');
  run.settle('c', null);
  assert.equal(run.next(), null);
  assert.equal(run.summary((k) => k.toUpperCase()), '3 of 4 refreshed. B failed: Claude gave no numbers');
  run.finishedAt = T + 9;
  const snap = run.snapshot();
  assert.deepEqual([snap.total, snap.done, snap.manual], [4, 4, true]);
  assert.deepEqual(snap.failed.map((f) => [f.key, f.text]), [['b', 'Claude gave no usage numbers']]);
  assert.equal(snap.doneAt.a, T + 1);
  assert.deepEqual(snap.summary.retry, ['b']);
  assert.ok(JSON.stringify(snap).length < 700, 'small');
});

test('Run: stop cancels the queue and keeps what was done', () => {
  const run = new refresh.Run({ manual: true, items: ['a', 'b', 'c', 'd'] });
  run.next();
  run.next();
  run.stop();
  assert.equal(run.next(), null);
  run.settle('a', null);
  run.settle('b', null);
  assert.equal(run.summary(), 'Stopped. 2 of 4 refreshed');
  assert.equal(run.snapshot().stopped, true);
});

test('Run: a manual click takes over an automatic run and counts only what the manual run asks', () => {
  const run = new refresh.Run({ manual: false, items: ['a', 'b', 'x'] });
  assert.equal(run.next(), 'a');
  run.settle('a', null);
  assert.equal(run.next(), 'b'); // being asked while the click comes
  assert.deepEqual([...run.settledKeys()], ['a']);
  run.takeOver({ items: ['c', 'd', 'e'], skipped: ['f'] });
  assert.equal(run.manual, true);
  assert.deepEqual(run.queue, ['c', 'd', 'e']);
  assert.equal(run.total, 1 + 1 + 3, 'b in flight, f fresh, c d e queued: a belonged to the automatic run');
  assert.equal(run.done, 1, 'only f so far');
  run.settle('b', null);
  assert.equal(run.done, 2);
  assert.equal(run.snapshot().doneAt.a, undefined, 'the automatic run is not shown');
});

test('Run: accounts not asked (idle, busy) count as done but never as refreshed', () => {
  const run = new refresh.Run({ manual: true, items: ['a', 'b', 'c'] });
  run.settle(run.next(), null);
  run.skip(run.next(), 'expired');
  run.skip(run.next(), 'busy');
  assert.equal(run.done, 3);
  assert.equal(run.summary((k) => k), '1 of 3 refreshed, 1 idle not asked, 1 busy not asked');
  run.finishedAt = 1;
  const snap = run.snapshot();
  assert.deepEqual(snap.notAsked.map((n) => [n.key, n.why]), [['b', 'expired'], ['c', 'busy']]);
  assert.match(snap.notAsked[0].text, /Idle/);
});

test('Run: a keyed run is partial', () => {
  assert.equal(new refresh.Run({ manual: true, items: ['a'], partial: true }).partial, true);
  assert.equal(new refresh.Run({ manual: true, items: ['a'] }).partial, false);
});

test('Run: a takeover after a stop works again (a new click is a new decision)', () => {
  const run = new refresh.Run({ manual: false, items: ['a'] });
  run.stop();
  run.takeOver({ items: ['a'], skipped: [] });
  assert.equal(run.next(), 'a');
});

test('buildState gives the failed check a friendly reason beside the raw error', () => {
  const { buildState } = require('../state');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refresh-state-'));
  const k = dir.toLowerCase();
  const base = { accounts: [{ label: 'One', group: 'G', configDir: dir }], groups: ['G'], activeDir: dir, selectedKey: '', period: '7d', workspaceFolders: [], status: new Map(), plans: new Map(), chats: new Map(), models: new Map() };
  const bad = buildState({ ...base, live: new Map([[k, { checking: false, checkedAt: 5, error: 'Claude did not answer in time' }]]) }).groups[0].accounts[0].live;
  assert.equal(bad.error, 'Claude did not answer in time');
  assert.equal(bad.reason.code, 'timeout');
  assert.equal(buildState(base).groups[0].accounts[0].live.reason, undefined);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------- what the panel draws ----------

const root = path.join(__dirname, '..');
const panelSrc = fs.readFileSync(path.join(root, 'media/panel.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'media/panel.css'), 'utf8');
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let live = { textContent: '' };
const $ = (sel) => (sel === '#refresh-live' ? live : null);
const panel = (state) => {
  const a = panelSrc.indexOf('const DONE_SHOW_MS');
  const b = panelSrc.indexOf('function renderAccounts');
  const I = { sync: '<svg id="sync"></svg>', check: '<svg id="check"></svg>', warn: '<svg id="warn"></svg>', clock: '<svg id="clock"></svg>' };
  const ago = (ms) => (ms ? '2m' : '');
  const agoLong = () => '2 minutes ago';
  return new Function('state', 'I', 'esc', 'ago', 'agoLong', '$', `${panelSrc.slice(a, b)}; return { refreshedAll, refreshAllButton, rowMark, refreshSummary, announceRun };`)(state, I, esc, ago, agoLong, $);
};
const run = (o) => ({ manual: true, total: 10, done: 3, failed: [], queue: [], current: [], doneAt: {}, startedAt: Date.now(), finishedAt: 0, stopped: false, summary: null, ...o });
const acct = (key, live) => ({ key, label: key, live: live || {} });

test('header: the spinner and "3/10" while a manual run goes, and the button stops it', () => {
  const p = panel({ groups: [{ accounts: [] }], refreshRun: run({ queue: ['x', 'y'], failed: [{ key: 'f', text: 'Claude gave no usage numbers' }] }) });
  assert.match(p.refreshedAll(), />3\/10</);
  assert.match(p.refreshedAll(), /2 waiting, 1 failed/);
  const b = p.refreshAllButton();
  assert.match(b, /data-act="stopRefresh"/);
  assert.match(b, /title="Stop refreshing"/);
  assert.match(b, /class="icon-btn sync refresh-all spin stop"/);
  assert.doesNotMatch(b, / disabled/);
});

test('header: stopping shows it, idle shows the normal refresh button and the age', () => {
  const stopping = panel({ groups: [], refreshRun: run({ stopped: true }) }).refreshAllButton();
  assert.match(stopping, /disabled/);
  const idle = panel({ groups: [{ accounts: [] }], refreshRun: null, refreshedAllAt: Date.now() });
  assert.match(idle.refreshAllButton(), /data-act="refreshAll"/);
  assert.doesNotMatch(idle.refreshAllButton(), /spin/);
  assert.match(idle.refreshedAll(), /data-ago-short/);
  const auto = panel({ groups: [{ accounts: [] }], refreshRun: null });
  assert.equal(auto.refreshedAll(), '');
});

test('rows: queued, checking, just done, failed, and nothing outside a manual run', () => {
  const now = Date.now();
  const p = panel({ refreshRun: run({ queue: ['q'], current: ['c'], doneAt: { d: now - 500, old: now - 60000 }, failed: [{ key: 'f', text: 'Unknown error', raw: 'boom' }] }) });
  assert.match(p.rowMark(acct('q')), /class="rs queued"/);
  assert.match(p.rowMark(acct('c')), /class="rs checking"/);
  assert.match(p.rowMark(acct('d')), /class="rs done" .*data-done-at="\d+"/);
  assert.equal(p.rowMark(acct('old')), '');
  const f = p.rowMark(acct('f'));
  assert.match(f, /class="rs failed"/);
  assert.match(f, /Could not refresh: Unknown error\nboom/);
  assert.equal(p.rowMark(acct('other')), '');
  const quiet = panel({ refreshRun: null });
  assert.equal(quiet.rowMark(acct('q')), '');
  assert.match(quiet.rowMark(acct('c', { checking: true })), /class="rs checking"/, 'an automatic check shows only the checking icon');
});

test('rows: after the run ends the done and failed marks stay for the summary time, the queue marks go', () => {
  const p = panel({ refreshRun: run({ finishedAt: Date.now(), queue: ['q'], doneAt: { d: Date.now() }, failed: [{ key: 'f', text: 'Timed out' }] }) });
  assert.equal(p.rowMark(acct('q')), '');
  assert.match(p.rowMark(acct('d')), /rs done/);
  assert.match(p.rowMark(acct('f')), /rs failed/);
});

test('summary: text, Retry failed with the failed keys, hides itself after 8 s', () => {
  const at = Date.now();
  const s = panel({ refreshRun: run({ finishedAt: at, total: 10, failed: [{ key: 'riya', text: 'x' }], summary: { text: '9 of 10 refreshed. Riya failed: Claude gave no numbers', retry: ['riya'] } }) }).refreshSummary();
  assert.match(s, /9 of 10 refreshed\. Riya failed: Claude gave no numbers/);
  assert.match(s, /data-act="retryFailed" data-keys="\[&quot;riya&quot;\]">Retry failed</);
  assert.match(s, /refresh-sum bad/);
  assert.match(s, new RegExp(`data-hide-at="${at + 8000}"`));
  const ok = panel({ refreshRun: run({ finishedAt: at, summary: { text: 'All 10 accounts refreshed', retry: [] } }) }).refreshSummary();
  assert.doesNotMatch(ok, /Retry failed/);
  assert.doesNotMatch(ok, /bad/);
  assert.equal(panel({ refreshRun: run({ finishedAt: at - 9000, summary: { text: 'x', retry: [] } }) }).refreshSummary(), '', 'too old');
  assert.equal(panel({ refreshRun: run({ summary: null }) }).refreshSummary(), '', 'still running');
});

test('single refresh: the failure note, the up-to-date label and the meter flash are in the panel code', () => {
  const a = panelSrc.indexOf('function failNote');
  const b = panelSrc.indexOf('function renderUsage');
  const failNote = new Function('esc', 'I', `${panelSrc.slice(a, b)}; return failNote;`)(esc, { warn: '<svg id="warn"></svg>' });
  const acc = { key: 'k' };
  const html = failNote(acc, { error: 'Claude did not answer in time', reason: { text: 'Claude took too long to answer (timed out)' } }, true);
  assert.match(html, /Claude took too long to answer \(timed out\)\. Showing the last saved numbers\./);
  assert.match(html, /title="Claude said: Claude did not answer in time"/);
  assert.match(html, /<svg id="warn">/);
  assert.match(html, /data-act="refreshUsage" data-key="k" aria-label="Retry usage check for ">Retry</);
  assert.match(failNote(acc, { error: 'x' }, false), /Unknown error\.<\/span>/);
  assert.match(failNote(acc, { error: 'x', checking: true }, true), /Retrying\.\.\./);
  assert.match(panelSrc, /data-hold="up to date" data-hold-until/);
  assert.match(panelSrc, /moved\('session'\)/);
});

test('css: shimmer, flash and row marks have a reduced-motion rule and use theme colors', () => {
  const tail = css.slice(css.indexOf('/* Refreshing: row marks'));
  const reduced = tail.slice(tail.indexOf('prefers-reduced-motion'));
  assert.match(reduced, /#limits\.checking \.meter \.bar i[^}]*animation: none/);
  assert.match(reduced, /\.meter\.flash \{ animation: none/);
  assert.match(reduced, /\.rs\.checking svg \{ animation: none/);
  assert.match(tail, /\.rs\.done \{ color: var\(--ok\)/);
  assert.match(tail, /\.rs\.failed \{ color: var\(--err\)/);
  assert.doesNotMatch(tail.replace(/var\([^)]*\)/g, ''), /(color|background): #/, 'no hard-coded colors outside a theme fallback');
});

test('no long dashes in the new code and texts', () => {
  for (const f of ['refresh.js', 'test/refresh.test.js']) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8').replace(/\\u201[34]/g, ''), /[\u2013\u2014]/, f);
});

test('rows: an idle login shows the idle mark with why it was not asked', () => {
  const p = panel({ refreshRun: run({ notAsked: [{ key: 'i', why: 'expired', text: 'Idle: its login needs renewing, so it was not asked. Open it and press Renew login' }] }) });
  const m = p.rowMark(acct('i'));
  assert.match(m, /class="rs idle"/);
  assert.match(m, /Idle: its login needs renewing/);
  assert.match(m, /<svg id="clock">/);
});

test('summary: idle accounts are named in the line and make it a warning, without a Retry button of their own', () => {
  const at = Date.now();
  const s = panel({ refreshRun: run({ finishedAt: at, notAsked: [{ key: 'i', why: 'expired', text: 'x' }], summary: { text: '9 of 10 refreshed, 1 idle not asked', retry: [] } }) }).refreshSummary();
  assert.match(s, /9 of 10 refreshed, 1 idle not asked/);
  assert.match(s, /refresh-sum bad/);
  assert.doesNotMatch(s, /Retry failed/);
});

test('accessibility: one live region says the start and the summary; the visible parts are not live regions', () => {
  const at = Date.now();
  const going = panel({ groups: [{ accounts: [] }], refreshRun: run({ total: 10 }) });
  assert.doesNotMatch(going.refreshedAll(), /role="status"|aria-live/);
  going.announceRun();
  assert.equal(live.textContent, 'Refreshing the usage of 10 accounts');
  const over = panel({ refreshRun: run({ finishedAt: at, summary: { text: 'All 10 accounts refreshed', retry: [] } }) });
  assert.doesNotMatch(over.refreshSummary(), /role="status"|aria-live/);
  over.announceRun();
  assert.equal(live.textContent, 'All 10 accounts refreshed');
  panel({ refreshRun: null }).announceRun();
  assert.equal(live.textContent, '');
  assert.match(panelSrc, /<div id="refresh-live" class="sr-only" role="status" aria-live="polite" aria-atomic="true"><\/div>/);
  assert.match(css, /\.sr-only \{[^}]*clip: rect/);
  assert.match(css, /\.rs\.done\.gone \{[^}]*visibility: hidden/);
});

test('header: the Stop button has a square in the middle of the turning arrows', () => {
  const b = panel({ groups: [], refreshRun: run() }).refreshAllButton();
  assert.match(b, /<i class="stop-sq" aria-hidden="true"><\/i>/);
  assert.match(css, /\.stop-sq \{[^}]*background: currentColor/);
  assert.doesNotMatch(panel({ groups: [], refreshRun: null }).refreshAllButton(), /stop-sq/);
});

test('single refresh: an idle login offers Renew login (never a silent check), an ended one Sign in, and waits are explained', () => {
  const a = panelSrc.indexOf('function idleNote');
  const b = panelSrc.indexOf('/** Why a refresh failed');
  const idleNote = new Function('esc', 'I', `${panelSrc.slice(a, b)}; return idleNote;`)(esc, { warn: '<svg id="warn"></svg>' });
  const acc = { key: 'k', label: 'Riya' };
  const idle = idleNote(acc, { idle: 'expired' });
  assert.match(idle, /This login is idle\. Checking would renew it\./);
  assert.match(idle, /data-act="renewLogin" data-key="k">Renew login</);
  assert.doesNotMatch(idle, /data-act="refreshUsage"/);
  assert.match(idleNote(acc, { idle: 'expired', renewWait: 'waking' }), /woke up: wait a few minutes/);
  assert.match(idleNote(acc, { idle: 'expired', renewWait: 'offline' }), /did not answer: check the network/);
  const ended = idleNote(acc, { idle: 'expired', ended: true });
  assert.match(ended, /ended and cannot be renewed/);
  assert.match(ended, /data-act="signIn" data-key="k">Sign in</);
  assert.doesNotMatch(ended, /Renew login/);
  const empty = idleNote(acc, { idle: 'empty' });
  assert.match(empty, /no tokens/);
  assert.match(empty, /data-act="signIn"/);
  assert.match(idleNote(acc, { idle: 'busy' }), /aria-label="Retry usage check for Riya"/);
});

test('single refresh: the Retry button names its account, and a meter flashes once per answer', () => {
  const a = panelSrc.indexOf('function failNote');
  const b = panelSrc.indexOf('function renderUsage');
  const failNote = new Function('esc', 'I', `${panelSrc.slice(a, b)}; return failNote;`)(esc, { warn: '' });
  assert.match(failNote({ key: 'k', label: 'Riya' }, { error: 'x', reason: { text: 'Timed out' } }, true), /aria-label="Retry usage check for Riya">Retry</);
  assert.match(panelSrc, /flashed\.get\(a\.key\) !== fresh\.at/);
  assert.match(panelSrc, /flashed\.set\(a\.key, fresh\.at\)/);
});

test('a second click right after Refresh all is not a Stop', () => {
  assert.match(panelSrc, /case 'stopRefresh': return Date\.now\(\) - lastRefreshClick < STOP_GUARD_MS \? undefined : send\('stopRefresh'\)/);
  assert.match(panelSrc, /const STOP_GUARD_MS = 500/);
  assert.match(panelSrc, /lastRefreshClick = Date\.now\(\);\r?\n\s+return send\('refreshAll'\)/);
});
