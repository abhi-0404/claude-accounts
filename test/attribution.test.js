const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const attr = require('../attribution');

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 22, 8, 0, 0);

test('split: everything while this PC was active is mine', () => {
  const r = attr.split([{ t: T0 + 30 * MIN, pct: 10 }, { t: T0 + 60 * MIN, pct: 25 }], T0, [T0 + 10 * MIN, T0 + 45 * MIN], T0 + 70 * MIN);
  assert.deepEqual([r.mine, r.others, r.estimated], [25, 0, true]);
});

test('split: everything with no local activity is others', () => {
  const r = attr.split([{ t: T0 + 30 * MIN, pct: 10 }, { t: T0 + 60 * MIN, pct: 25 }], T0, [], T0 + 70 * MIN);
  assert.deepEqual([r.mine, r.others], [0, 25]);
});

test('split: mixed intervals, the chain starts at 0% on the window start', () => {
  const samples = [{ t: T0 + 30 * MIN, pct: 10 }, { t: T0 + 3 * HOUR, pct: 30 }, { t: T0 + 4 * HOUR, pct: 34 }];
  // Activity only in the first interval (0 -> 10) and the last (30 -> 34).
  const r = attr.split(samples, T0, [T0 + 20 * MIN, T0 + 3 * HOUR + 30 * MIN], T0 + 5 * HOUR);
  assert.deepEqual([r.mine, r.others], [14, 20]);
});

test('split: activity within the grace window counts, beyond it does not', () => {
  const samples = [{ t: T0 + HOUR, pct: 5 }, { t: T0 + 2 * HOUR, pct: 9 }];
  const near = attr.split(samples, T0, [T0 + 2 * HOUR + 90 * 1000], T0 + 3 * HOUR); // 1.5 min after the reading
  assert.equal(near.mine, 4);
  const far = attr.split(samples, T0, [T0 + 2 * HOUR + 5 * MIN], T0 + 3 * HOUR);
  assert.equal(far.mine, 0);
  assert.equal(far.others, 9);
  // The reply that produced a reading is not counted again for the next rise (no grace on the near side).
  const before = attr.split(samples, T0, [T0 + HOUR - 90 * 1000], T0 + 3 * HOUR);
  assert.equal(before.mine, 5);
  assert.equal(before.others, 4);
});

test('split: negative deltas are ignored and the parts still add up to the latest percent', () => {
  const samples = [{ t: T0 + HOUR, pct: 20 }, { t: T0 + 2 * HOUR, pct: 10 }, { t: T0 + 3 * HOUR, pct: 18 }];
  const r = attr.split(samples, T0, [T0 + 2.5 * HOUR], T0 + 4 * HOUR);
  // raw: others 20, mine 8 (total 28) scaled to the 18 shown
  assert.equal(r.mine + r.others, 18);
  assert.ok(r.mine > 0 && r.others > r.mine);
});

test('split: rounding drift never breaks mine + others = latest', () => {
  const samples = [{ t: T0 + HOUR, pct: 3 }, { t: T0 + 2 * HOUR, pct: 7 }, { t: T0 + 3 * HOUR, pct: 11 }];
  const r = attr.split(samples, T0, [T0 + 2 * HOUR], T0 + 4 * HOUR);
  assert.equal(Math.round((r.mine + r.others) * 10) / 10, 11);
});

test('split: a newer shown percent than the last sample is added as a final interval', () => {
  const r = attr.split([{ t: T0 + HOUR, pct: 10 }], T0, [], T0 + 2 * HOUR, { latest: 16 });
  assert.deepEqual([r.mine, r.others], [0, 16]);
});

test('split: no samples or 0% gives zeros', () => {
  assert.deepEqual(attr.split([], T0, [T0], T0 + HOUR), { mine: 0, others: 0, estimated: true });
  assert.deepEqual(attr.split([{ t: T0 + HOUR, pct: 0 }], T0, [T0], T0 + HOUR), { mine: 0, others: 0, estimated: true });
  assert.deepEqual(attr.split(null, T0, null, T0), { mine: 0, others: 0, estimated: true });
});

test('split: samples before the window start are ignored', () => {
  const r = attr.split([{ t: T0 - HOUR, pct: 90 }, { t: T0 + HOUR, pct: 4 }], T0, [], T0 + 2 * HOUR);
  assert.deepEqual([r.mine, r.others], [0, 4]);
});

test('anyIn: boundaries are (from, to]', () => {
  assert.equal(attr.anyIn([10, 20], 10, 15), false);
  assert.equal(attr.anyIn([10, 20], 9, 10), true);
  assert.equal(attr.anyIn([], 0, 100), false);
});

test('accountSplit: uses the samples of the current windows and hides a split with no others', () => {
  const se = T0 + 5 * HOUR;
  const we = T0 + 3 * 24 * HOUR;
  const acc = {
    samples: [
      { at: T0 - 10 * HOUR, s: 50, se: T0 - 5 * HOUR, w: 20, we },
      { at: T0 + HOUR, s: 10, se, w: 22, we },
      { at: T0 + 2 * HOUR, s: 30, se: se + 60 * 1000, w: 30, we: we + 5 * MIN }, // reset times arrive a little different
    ],
  };
  const plan = { session: { percent: 30, resetsAt: new Date(se).toISOString() }, weekly: { percent: 30, resetsAt: new Date(we).toISOString() } };
  const r = attr.accountSplit(acc, plan, [T0 + 90 * MIN], T0 + 3 * HOUR);
  assert.deepEqual(r.session, { mine: 20, others: 10 });
  assert.ok(r.weekly.others >= 1);
  const allMine = attr.accountSplit(acc, { session: plan.session }, [T0 + 30 * MIN, T0 + 90 * MIN], T0 + 3 * HOUR);
  assert.equal(allMine, null);
  assert.equal(attr.accountSplit(null, plan, [], T0), null);
  assert.equal(attr.accountSplit(acc, { session: { percent: 5 } }, [], T0), null);
});

// ---------- transcript lines ----------

const owner = (id) => JSON.stringify({ type: 'session-owner', accountUuid: id, via: 'login' });
const reply = (iso) => JSON.stringify({ type: 'assistant', timestamp: iso, message: { role: 'assistant', content: 'a "type":"assistant" in text' } });
const A = 'aaaaaaaa-1111-2222-3333-444444444444';
const B = 'BBBBBBBB-1111-2222-3333-444444444444';

test('parseText: replies belong to the latest session-owner line, owner can switch mid-file', () => {
  const text = [owner(A), reply('2026-12-22T08:00:00.000Z'), owner(B), reply('2026-12-22T09:00:00.000Z'), reply('2026-12-22T09:01:00.000Z'), owner(A), reply('2026-12-22T10:00:00.000Z')].join('\n') + '\n';
  const s = attr.parseText(text, { owner: '', hits: [] });
  assert.deepEqual(s.hits.map((h) => h[0]), [A, B.toLowerCase(), B.toLowerCase(), A]);
  assert.equal(s.hits[0][1], Date.parse('2026-12-22T08:00:00.000Z'));
});

test('parseText: lines without a time, garbage, replies before any owner, and old replies are skipped', () => {
  const text = [
    reply('2026-12-22T07:00:00.000Z'), // no owner yet
    owner(A),
    JSON.stringify({ type: 'assistant', message: {} }), // no timestamp
    JSON.stringify({ type: 'assistant', timestamp: 'not a time' }),
    '{ broken json',
    '',
    JSON.stringify({ type: 'user', timestamp: '2026-12-22T08:00:00.000Z' }),
    '{"type":"session-owner"}', // no id: owner stays
    reply('2026-12-01T00:00:00.000Z'), // older than the cut-off
    reply('2026-12-22T08:30:00.000Z'),
  ].join('\n');
  const s = attr.parseText(text, { owner: '', hits: [] }, Date.parse('2026-12-15T00:00:00Z'));
  assert.deepEqual(s.hits, [[A, Date.parse('2026-12-22T08:30:00.000Z')]]);
});

// ---------- scanner ----------

function tmpRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-'));
  fs.mkdirSync(path.join(root, 'proj-one'));
  fs.mkdirSync(path.join(root, 'proj-two'));
  return root;
}

test('ActivityScanner: groups by account, caches unchanged files and reads only appended lines', async () => {
  const root = tmpRoot();
  const now = Date.parse('2026-12-22T12:00:00Z');
  const f1 = path.join(root, 'proj-one', 'c1.jsonl');
  const f2 = path.join(root, 'proj-two', 'c2.jsonl');
  fs.writeFileSync(f1, [owner(A), reply('2026-12-22T08:00:00.000Z'), reply('2026-12-22T08:05:00.000Z')].join('\n') + '\n');
  fs.writeFileSync(f2, [owner(B), reply('2026-12-22T09:00:00.000Z')].join('\n') + '\n');
  fs.writeFileSync(path.join(root, 'proj-two', 'notes.txt'), 'x');
  const sc = new attr.ActivityScanner();
  let out = await sc.scan(root, now);
  assert.equal(out[A].length, 2);
  assert.equal(out[B.toLowerCase()].length, 1);

  // Unchanged: the cached entry is reused (same object, offset untouched).
  const before = sc.files.get(f1);
  out = await sc.scan(root, now);
  assert.equal(sc.files.get(f1), before);
  assert.equal(out[A].length, 2);

  // Appended: the owner carries over and only the new lines are read; a partial last line waits.
  const offset = before.offset;
  fs.appendFileSync(f1, reply('2026-12-22T10:00:00.000Z') + '\n' + reply('2026-12-22T11:00:00.000Z').slice(0, 20));
  out = await sc.scan(root, now);
  assert.ok(sc.files.get(f1).offset > offset);
  assert.equal(out[A].length, 3);
  fs.appendFileSync(f1, reply('2026-12-22T11:00:00.000Z').slice(20) + '\n');
  out = await sc.scan(root, now);
  assert.equal(out[A].length, 4);
  assert.deepEqual(out[A], [...out[A]].sort((a, b) => a - b));

  // A rewritten (shorter) file is read from the start; a deleted file is forgotten.
  fs.writeFileSync(f1, owner(B) + '\n' + reply('2026-12-22T11:30:00.000Z') + '\n');
  fs.unlinkSync(f2);
  out = await sc.scan(root, now);
  assert.equal(out[A], undefined);
  assert.equal(out[B.toLowerCase()].length, 1);
  assert.equal(sc.files.has(f2), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('ActivityScanner: files untouched for more than 14 days are skipped, a missing folder gives nothing', async () => {
  const root = tmpRoot();
  const f = path.join(root, 'proj-one', 'old.jsonl');
  fs.writeFileSync(f, [owner(A), reply('2026-12-22T08:00:00.000Z')].join('\n') + '\n');
  const sc = new attr.ActivityScanner();
  assert.deepEqual(await sc.scan(root, Date.now() + 15 * 24 * HOUR), {});
  assert.deepEqual(await sc.scan(path.join(root, 'missing')), {});
  fs.rmSync(root, { recursive: true, force: true });
});

test('ActivityScanner: a line longer than one chunk is handled', async () => {
  const root = tmpRoot();
  const f = path.join(root, 'proj-one', 'big.jsonl');
  const big = JSON.stringify({ type: 'user', text: 'x'.repeat(2.5 * 1024 * 1024) });
  fs.writeFileSync(f, [owner(A), big, reply('2026-12-22T08:00:00.000Z')].join('\n') + '\n');
  const out = await new attr.ActivityScanner().scan(root, Date.parse('2026-12-22T12:00:00Z'));
  assert.equal(out[A].length, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- what the panel and the phone get and draw ----------

const root = path.join(__dirname, '..');
const root0 = root; // the repo folder (some tests below use `root` for temporary folders)
const panelSrc = fs.readFileSync(path.join(root, 'media/panel.js'), 'utf8');
const splitView = (() => {
  const a = panelSrc.indexOf('function splitView');
  const b = panelSrc.indexOf('function meter(');
  return new Function(`${panelSrc.slice(a, b)}; return splitView;`)();
})();

test('splitView: whole numbers add up to the percent shown, tooltip and label carry both parts', () => {
  const v = splitView(42, { mine: 18.4, others: 23.6 });
  assert.equal(v.mine + v.others, 42);
  assert.match(v.tip, /You \(this PC\): 18%/);
  assert.match(v.tip, /Others \(elsewhere\): 24%/);
  assert.match(v.tip, /Estimated from when this PC was active/);
  assert.match(v.tip, /web or phone app/);
  assert.equal(v.aria, 'you 18%, others 24%');
  assert.ok(v.mineW + v.othersW <= 100);
});

test('splitView: nothing to show gives null, so the meter renders as before', () => {
  assert.equal(splitView(40, null), null);
  assert.equal(splitView(40, { mine: 40, others: 0 }), null);
  assert.equal(splitView(40, { mine: 39.5, others: 0.5 }), null);
  assert.equal(splitView(0, { mine: 0, others: 5 }), null);
});

test('splitView: segments never exceed the bar', () => {
  const v = splitView(100, { mine: 60, others: 55 });
  assert.equal(v.mineW + v.othersW, 100);
});

test('the meter has no extra markup without a split, and the split uses a theme color', () => {
  const m = panelSrc.slice(panelSrc.indexOf('function meter('), panelSrc.indexOf('/** "in 3h 20m"'));
  assert.match(m, /sv \? `<span class="split-tag"/);
  assert.match(m, /: `<i style="width:\$\{clamp\(p\)\}%"><\/i>`/);
  const css = fs.readFileSync(path.join(root, 'media/panel.css'), 'utf8');
  assert.match(css, /--others: var\(--vscode-terminal-ansiBrightCyan, #[0-9a-f]{6}\)/i);
  assert.doesNotMatch(css.match(/--others:[^;]+/)[0], /--accent|--warn|--err|errorForeground/);
});

test('buildState puts the split on each account, and the phone gets whole numbers only', () => {
  const { buildState } = require('../state');
  const ph = require('../phone');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attr-state-'));
  const k = dir.toLowerCase();
  const split = { session: { mine: 10.4, others: 5.2 }, weekly: null };
  const s = buildState({
    accounts: [{ label: 'One', group: 'G', configDir: dir }],
    groups: ['G'], activeDir: dir, selectedKey: '', period: '7d', workspaceFolders: [],
    status: new Map(), plans: new Map(), chats: new Map(), models: new Map(), splits: new Map([[k, split]]),
  });
  assert.deepEqual(s.groups[0].accounts[0].split, split);
  const none = buildState({ accounts: [{ label: 'One', group: 'G', configDir: dir }], groups: ['G'], activeDir: dir, selectedKey: '', period: '7d', workspaceFolders: [], status: new Map(), plans: new Map(), chats: new Map(), models: new Map() });
  assert.equal(none.groups[0].accounts[0].split, null);
  const pub = ph.publicAccounts([{ key: 'k', label: 'L', signedIn: true, sessionPercent: 16, weeklyPercent: 30, split }]);
  assert.deepEqual(pub[0].sessionSplit, { mine: 10, others: 6 });
  assert.equal(pub[0].weeklySplit, null);
  assert.equal(ph.publicAccounts([{ key: 'k', label: 'L', signedIn: true }])[0].sessionSplit, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('addSend keeps a week of auto-start sends per account, without touching the old log', () => {
  const autostart = require('../autostart');
  const now = Date.UTC(2026, 11, 22, 12);
  const old = { a: [now - 8 * 24 * HOUR, now - HOUR], b: [now - 8 * 24 * HOUR] };
  const out = autostart.addSend(old, 'a', now, now);
  assert.deepEqual(out, { a: [now - HOUR, now] });
  assert.equal(old.a.length, 2);
  assert.deepEqual(autostart.addSend(null, 'x', now), { x: [now] });
  assert.deepEqual(autostart.addSend({ x: 'bad' }, 'x', now), { x: [now] });
});

test('split: the reply behind a reading does not claim the next rise (a number is stored when first seen)', () => {
  // 30% first seen at 30 min (reply at 29.5 min), 50% first seen at 150 min: the 20 points came from someone else.
  const r = attr.split([{ t: 30 * MIN, pct: 30 }, { t: 150 * MIN, pct: 50 }], 0, [10 * MIN, 20 * MIN, 29.5 * MIN], 151 * MIN, { latest: 50 });
  assert.deepEqual([r.mine, r.others], [30, 20]);
});

test('split: a number last seen later (seen) moves the start of the next interval', () => {
  const samples = [{ t: 30 * MIN, pct: 30, seen: 100 * MIN }, { t: 150 * MIN, pct: 50 }];
  // A local reply at 60 min did not change the whole-number percent; the rise at 150 min was not from it.
  const r = attr.split(samples, 0, [29 * MIN, 60 * MIN], 151 * MIN, { latest: 50 });
  assert.deepEqual([r.mine, r.others], [30, 20]);
  // A reply after the last sighting does count.
  const r2 = attr.split(samples, 0, [29 * MIN, 120 * MIN], 151 * MIN, { latest: 50 });
  assert.deepEqual([r2.mine, r2.others], [50, 0]);
});

test('windowSamples: a sample out of order does not cut the window short', () => {
  const end = T0 + 5 * HOUR;
  const samples = [
    { at: T0 + 2 * HOUR, s: 20, se: end },
    { at: T0 - 9 * HOUR, s: 90, se: end }, // out of order and older than the window
    { at: T0 + HOUR, s: 10, se: end, seen: T0 + 90 * MIN },
    { at: T0 + 3 * HOUR, s: 30, se: end },
  ];
  const out = attr.windowSamples(samples, 'se', 's', end, 15 * MIN, T0);
  assert.deepEqual(out.map((x) => x.pct), [10, 20, 30]);
  assert.equal(out[0].seen, T0 + 90 * MIN);
});

test('mergeActivity: the same account id from several folders becomes one sorted list', () => {
  const out = attr.mergeActivity([{ a: [5, 9], b: [1] }, { a: [2, 7] }], { a: [6] });
  assert.deepEqual(out, { a: [2, 5, 6, 7, 9], b: [1] });
  assert.deepEqual(attr.mergeActivity(null, null), {});
});

test('history.record keeps when an unchanged reading was last seen, without marking the store changed', () => {
  const h = require('../history');
  const store = h.emptyStore();
  const plan = (at) => ({ fetchedAt: at, session: { percent: 10, resetsAt: new Date(T0 + 5 * HOUR).toISOString() }, weekly: null });
  assert.equal(h.record(store, 'k', plan(T0), T0), true);
  assert.equal(h.record(store, 'k', plan(T0 + 40 * MIN), T0 + 40 * MIN), false);
  const [x] = store.accounts.k.samples;
  assert.equal(x.at, T0);
  assert.equal(x.seen, T0 + 40 * MIN);
  assert.equal(store.accounts.k.samples.length, 1);
});

test('ActivityScanner: helper agents (subagents) count for the account that owns their chat', async () => {
  const root = tmpRoot();
  const now = Date.parse('2026-12-22T12:00:00Z');
  const chat = path.join(root, 'proj-one', 'sess1.jsonl');
  fs.writeFileSync(chat, [owner(A), reply('2026-12-22T08:00:00.000Z')].join('\n') + '\n');
  const subDir = path.join(root, 'proj-one', 'sess1', 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'agent-1.jsonl'), [reply('2026-12-22T08:10:00.000Z'), reply('2026-12-22T08:11:00.000Z'), 'junk'].join('\n') + '\n');
  fs.writeFileSync(path.join(subDir, 'notes.txt'), 'x');
  // A helper agent whose chat file is gone is skipped.
  const orphan = path.join(root, 'proj-two', 'gone', 'subagents');
  fs.mkdirSync(orphan, { recursive: true });
  fs.writeFileSync(path.join(orphan, 'agent-9.jsonl'), reply('2026-12-22T08:20:00.000Z') + '\n');
  const sc = new attr.ActivityScanner();
  let out = await sc.scan(root, now);
  assert.equal(out[A].length, 3);
  assert.equal(Object.keys(out).length, 1);
  // It keeps growing, read incrementally.
  fs.appendFileSync(path.join(subDir, 'agent-1.jsonl'), reply('2026-12-22T09:00:00.000Z') + '\n');
  out = await sc.scan(root, now);
  assert.equal(out[A].length, 4);
  fs.rmSync(root, { recursive: true, force: true });
});

test('ActivityScanner: dump and load keep what was read, a damaged dump is ignored, and a cancelled scan stops', async () => {
  const root = tmpRoot();
  const now = Date.parse('2026-12-22T12:00:00Z');
  const f = path.join(root, 'proj-one', 'c.jsonl');
  fs.writeFileSync(f, [owner(A), reply('2026-12-22T08:00:00.000Z')].join('\n') + '\n');
  const first = new attr.ActivityScanner();
  await first.scan(root, now);
  assert.equal(first.dirty, true);
  const dump = JSON.parse(JSON.stringify(first.dump(now)));
  assert.equal(first.dirty, false);

  const second = new attr.ActivityScanner();
  second.load(dump);
  const cached = second.files.get(f);
  assert.ok(cached && cached.offset > 0);
  const out = await second.scan(root, now);
  assert.equal(second.files.get(f), cached, 'unchanged file was not read again');
  assert.equal(second.dirty, false);
  assert.equal(out[A].length, 1);
  // New lines after loading are read from the saved offset.
  fs.appendFileSync(f, reply('2026-12-22T09:00:00.000Z') + '\n');
  assert.equal((await second.scan(root, now))[A].length, 2);

  for (const bad of [null, 'x', 42, { files: 5 }, { files: { [f]: { size: 'a' } } }, { files: { [f]: { size: 1, mtimeMs: 1, offset: 9, owner: '', hits: {} } } }, { files: { [f]: { size: 9, mtimeMs: 1, offset: 1, owner: '', hits: { u: ['x'] } } } }]) {
    const sc = new attr.ActivityScanner();
    sc.load(bad);
    assert.equal(sc.files.size, 0);
  }

  const stopped = new attr.ActivityScanner();
  await stopped.scan(root, now, { cancelled: () => true });
  assert.equal(stopped.files.size, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------- the history chart ----------

const panelFns = (() => {
  const a = panelSrc.indexOf('function barSplit');
  const b = panelSrc.indexOf('/** The weekly-limit points of one cycle');
  return new Function(`${panelSrc.slice(a, b)}; return { barSplit, otherRuns };`)();
})();

test('chartSplit: a session bar and the weekly rises are split by who was active', () => {
  const se = T0 + 5 * HOUR;
  const we = T0 + 3 * 24 * HOUR;
  const acc = {
    samples: [
      { at: T0 + 30 * MIN, s: 10, se, w: 10, we },
      { at: T0 + 60 * MIN, s: 30, se, w: 20, we }, // a local reply at 55 min
      { at: T0 + 3 * HOUR, s: 50, se, w: 30, we }, // nobody local: others
    ],
  };
  const slots = [{ start: T0, end: se, peak: 50 }, { start: T0 - 40 * HOUR, end: T0 - 35 * HOUR, peak: 20 }];
  const r = attr.chartSplit(acc, slots, [T0 + 20 * MIN, T0 + 55 * MIN], T0 + 4 * HOUR, T0 - 24 * HOUR);
  assert.equal(r.from, T0 - 24 * HOUR);
  assert.deepEqual(r.slots, [[T0, 30, 20]]); // the older session is outside the covered range: no guess
  assert.deepEqual(r.rises, [T0 + 3 * HOUR]); // only the rise nobody local caused
  assert.deepEqual(r.mine, [T0 + 60 * MIN]); // the rise this PC caused; the first sample of the week starts before the covered range and is not judged
});

test('chartSplit: null when others used nothing, and the reply behind a reading does not claim the next rise', () => {
  const se = T0 + 5 * HOUR;
  const we = T0 + 3 * 24 * HOUR;
  const acc = { samples: [{ at: T0 + 30 * MIN, s: 10, se, w: 10, we }, { at: T0 + 60 * MIN, s: 30, se, w: 20, we }] };
  const slots = [{ start: T0, end: se, peak: 30 }];
  assert.equal(attr.chartSplit(acc, slots, [T0 + 20 * MIN, T0 + 55 * MIN], T0 + 4 * HOUR, T0 - HOUR), null);
  const r = attr.chartSplit(acc, slots, [T0 + 20 * MIN, T0 + 29.5 * MIN], T0 + 4 * HOUR, T0 - HOUR);
  assert.deepEqual(r.slots, [[T0, 10, 20]]);
  assert.deepEqual(r.rises, [T0 + 60 * MIN]);
  assert.equal(attr.chartSplit(null, slots, [], T0, T0), null);
});

test('chartSplit: a week whose start is before the covered range is not guessed', () => {
  const we = T0 + 24 * HOUR; // week started at T0 - 6 days, activity known only from T0 - 1 day
  const acc = { samples: [{ at: T0, s: 5, se: T0 + 2 * HOUR, w: 40, we }] };
  assert.equal(attr.chartSplit(acc, [], [], T0 + HOUR, T0 - 24 * HOUR), null);
});

test('panel: barSplit and otherRuns', () => {
  const at = { from: 1000, slots: [[2000, 18.4, 23.6], [3000, 10, 0]], rises: [] };
  assert.deepEqual(panelFns.barSplit({ start: 2000 }, at), { me: 18, ot: 24, meShare: (18.4 / 42) * 100 });
  assert.equal(panelFns.barSplit({ start: 3000 }, at).ot, 0);
  assert.equal(panelFns.barSplit({ start: 5000 }, { from: 1000, slots: [[5000, 30, 0.4]], rises: [] }).meShare, 100, 'no sliver of the other color when it rounds to 0');
  assert.equal(panelFns.barSplit({ start: 500 }, at), null, 'older than the activity data');
  assert.equal(panelFns.barSplit({ start: 4000 }, at), null, 'no readings');
  assert.equal(panelFns.barSplit({ start: 2000 }, null), null);
  const P = [{ t: 1000 }, { t: 1100 }, { t: 1200 }, { t: 1300 }, { t: 1400 }];
  assert.deepEqual(panelFns.otherRuns(P, new Set([1100, 1200, 1400]), 1000), [[0, 2], [3, 4]]);
  assert.deepEqual(panelFns.otherRuns(P, new Set([1100]), 1150), [], 'before the covered range');
  assert.deepEqual(panelFns.otherRuns(P, new Set(), 0), []);
});

test('the chart is unchanged when nobody else is shown, and legend, bars and line carry the split otherwise', () => {
  const h = panelSrc.slice(panelSrc.indexOf('function historyView'), panelSrc.indexOf('// Tables: by day'));
  assert.match(h, /const showSplit = Boolean\(at\)/);
  assert.match(h, /showSplit \? ' <span class="lg-split">\(<i class="lg-dash me"><\/i>me <i class="lg-dash ot"><\/i>others\)<\/span>' : ''/);
  assert.match(h, /bs \? `Me \(this PC\)\|\$\{bs\.me\}%` : ''/);
  assert.match(h, /showSplit \? curveRunPath|if \(showSplit\) for/);
});

test('chartSplit: the weekly state is seeded from before the covered range, so a late lower report is no phantom rise', () => {
  const cover = T0;
  const we = cover + 3 * 24 * HOUR; // the week began 4 days before the covered range
  const acc = {
    samples: [
      { at: cover - 2 * 24 * HOUR, s: 5, se: cover - 2 * 24 * HOUR + HOUR, w: 50, we },
      { at: cover + HOUR, s: 6, se: cover + 4 * HOUR, w: 40, we }, // a late, lower report
      { at: cover + 2 * HOUR, s: 8, se: cover + 4 * HOUR, w: 55, we },
    ],
  };
  const r = attr.chartSplit(acc, [], [], cover + 3 * HOUR, cover);
  assert.deepEqual(r.rises, [cover + 2 * HOUR]);
  assert.deepEqual(r.mine, []);
});

test('parseText: one time per minute, rounded down, repeats dropped; the scanner and its dump keep them unique', async () => {
  const lines = [owner(A), reply('2026-12-22T08:00:05.000Z'), reply('2026-12-22T08:00:40.000Z'), reply('2026-12-22T08:00:59.900Z'), reply('2026-12-22T08:01:10.000Z')].join('\n') + '\n';
  const st = attr.parseText(lines, { owner: '', hits: [] });
  assert.deepEqual(st.hits.map((h) => h[1]), [Date.parse('2026-12-22T08:00:00Z'), Date.parse('2026-12-22T08:01:00Z')]);

  // The same minute in a chat and in its helper agent is one entry in the result and in the dump.
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'proj-one', 'c.jsonl'), lines);
  const sub = path.join(root, 'proj-one', 'c', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'agent-1.jsonl'), [reply('2026-12-22T08:00:30.000Z'), reply('2026-12-22T08:02:00.000Z')].join('\n') + '\n');
  const sc = new attr.ActivityScanner();
  const now = Date.parse('2026-12-22T12:00:00Z');
  const out = await sc.scan(root, now);
  assert.equal(out[A].length, 3);
  assert.deepEqual(out[A], [...new Set(out[A])]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the chart explains grey bars, marks rises, and the weekly line is announced', () => {
  const h = panelSrc.slice(panelSrc.indexOf('function historyView'), panelSrc.indexOf('// Tables: by day'));
  assert.match(h, /Not split: no local history this far back/);
  assert.match(h, /Grey bars are before this PC's activity history \(14 days\)/);
  assert.match(h, /others raised the weekly line \$\{drawnRises\.length\} time/);
  assert.doesNotMatch(h, /odot/); // no dots: the cyan line parts alone show others
  assert.doesNotMatch(h, /oth-halo/); // one smooth line that changes colour, no outlined overlay
  assert.match(h, /const showSplit = Boolean\(at\) && \(slots\.some[\s\S]*?drawnRises\.length > 0\)/);
  // The hover only names who raised the line for rises that were judged.
  const t = panelSrc.slice(panelSrc.indexOf('function trackLine'), panelSrc.indexOf('function untrack'));
  assert.match(t, /m\.rises\.has\(rise\)\) rows\.push\('Last rise by\|others'\)/);
  assert.match(t, /m\.mine && m\.mine\.has\(rise\)/);
  const css = fs.readFileSync(path.join(root0, 'media/panel.css'), 'utf8');
  assert.match(css, /\.sbar\.split\.current > i\.me \{ background: var\(--link\)/);
  assert.match(css, /\.sbar\.split > i \{[^}]*box-shadow: inset 1px 0 0/);
  assert.match(css, /i\.ot \{ background: var\(--others\); border-radius/);
  assert.match(css, /path\.oth \{ stroke: var\(--others\); stroke-width: 2px/);
});

test('time left: the session pill shows hours and minutes, the week keeps whole units', () => {
  const pick = (name, end) => panelSrc.slice(panelSrc.indexOf(name), panelSrc.indexOf(end));
  const leftText = new Function(`${pick('function minsUntil', '/** "Resets in')}; ${panelSrc.slice(panelSrc.indexOf('function leftText'), panelSrc.lastIndexOf('/**', panelSrc.indexOf('How a meter is cut')))}; return leftText;`)();
  const at = (ms) => new Date(Date.now() + ms).toISOString();
  const H = 36e5, M = 6e4;
  assert.equal(leftText(at(10 * M - 500), true), '10 min left');
  assert.equal(leftText(at(3 * H + 20 * M - 500), true), '3h 20m left');
  assert.equal(leftText(at(2 * H + 500), true), '2h 1m left');
  assert.equal(leftText(at(4 * H + 59 * M + 30e3), true), '5h left');
  assert.equal(leftText(at(3 * H + 20 * M - 500)), '3h left');
  assert.equal(leftText(at(-M), true), '');
  const m = pick('function meter(', '/** "in 3h 20m"');
  assert.match(m, /kind === 'weekly' \|\| fine/);
  assert.match(fs.readFileSync(path.join(root0, 'media/panel.css'), 'utf8'), /\.left-pill:empty \{ display: none; \}/);
});
