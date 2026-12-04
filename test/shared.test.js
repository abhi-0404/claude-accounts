const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const shared = require('../shared');
const history = require('../history');
const autostart = require('../autostart');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ca-shared-'));
const H = 3600e3;
const WEEK = 7 * 24 * H;
const NOW = Date.UTC(2026, 0, 15, 12, 0);
const iso = (ms) => new Date(ms).toISOString();

function storeWith(key, entries) {
  const s = history.emptyStore();
  for (const [at, sp, send, wp, wend] of entries) history.record(s, key, { fetchedAt: at, session: { percent: sp, resetsAt: iso(send) }, weekly: { percent: wp, resetsAt: iso(wend) } }, NOW);
  return s;
}

test('two editors keep both their weeks, and merging again changes nothing', () => {
  const a = storeWith('k', [[NOW - 8 * 24 * H, 40, NOW - 8 * 24 * H + 2 * H, 30, NOW - WEEK + 24 * H]]);
  const b = storeWith('k', [[NOW - H, 10, NOW + 3 * H, 5, NOW + 24 * H]]);
  const m = history.mergeStores([a, b], NOW);
  assert.equal(Object.keys(m.accounts.k.windows).length, 2);
  assert.equal(m.accounts.k.samples.length, 2);
  assert.deepEqual(history.mergeStores([m, a, b, m], NOW), m);
  assert.equal(history.cycles(m, 'k', iso(NOW + 24 * H), 156, NOW).length, 2, 'this week and last week both show');
});

test('the same session seen by both editors stays one session, with the higher use', () => {
  const a = storeWith('k', [[NOW - 2 * H, 20, NOW + H, 5, NOW + 24 * H]]);
  const b = storeWith('k', [[NOW - H, 35, NOW + H + 700, 7, NOW + 24 * H - 60e3]]);
  const m = history.mergeStores([a, b], NOW);
  const w = Object.values(m.accounts.k.windows);
  assert.equal(w.length, 1);
  assert.equal(w[0].peak, 35);
  assert.equal(new Set(m.accounts.k.samples.map((x) => x.we)).size, 1, 'one weekly reset');
});

test('a late, lower report from another window adds no false growth', () => {
  const a = storeWith('k', [[NOW - 3 * H, 10, NOW + H, 5, NOW + 24 * H], [NOW - H, 20, NOW + H, 6, NOW + 24 * H]]);
  const b = storeWith('k', [[NOW - 2 * H, 8, NOW + H, 4, NOW + 24 * H]]);
  const m = history.mergeStores([a, b], NOW);
  assert.deepEqual(m.accounts.k.samples.map((x) => x.s), [10, 8, 20], 'nothing recorded is dropped');
  m.accounts.k.samples.push({ ...m.accounts.k.samples[2], s: 12, w: 5, at: NOW - 30 * 60e3 }, { ...m.accounts.k.samples[2], at: NOW - 10 * 60e3, s: 40, w: 9 });
  assert.equal(history.learnedShare(m, 'k'), 4 / 30, 'grew from 10 to 40 and from 5 to 9, once');
});

test('an account whose folder moved keeps its weeks; unknown folders stay, and the store is not changed', () => {
  const s = history.mergeStores([storeWith('c:\\old', [[NOW - WEEK, 40, NOW - WEEK + H, 30, NOW - 3 * 24 * H]]), storeWith('d:\\new', [[NOW - H, 10, NOW + H, 5, NOW + 4 * 24 * H]]), storeWith('c:\\gone', [[NOW - H, 1, NOW + H, 1, NOW + 24 * H]])], NOW);
  s.ids = { 'c:\\old': 'u1|o1', 'd:\\new': 'u1|o1', 'c:\\gone': 'u1|o2' };
  const before = JSON.stringify(s);
  const f = history.fold(s, ['d:\\new'], NOW);
  assert.deepEqual(Object.keys(f.accounts).sort(), ['c:\\gone', 'd:\\new'], 'another organization is not mixed in');
  assert.equal(Object.keys(f.accounts['d:\\new'].windows).length, 2);
  assert.equal(JSON.stringify(s), before);
  assert.deepEqual(history.fold(history.mergeStores([s, f], NOW), ['d:\\new'], NOW), f, 'saving the joined view is stable');
});

test('samples of the same moment with different windows do not multiply', () => {
  const s = { version: 1, accounts: { k: { windows: {}, samples: [{ at: NOW, s: 1, se: null, w: 5, we: NOW + H * 30 }, { at: NOW, s: 2, se: null, w: 4, we: NOW + H * 60 }] } } };
  let m = history.mergeStores([s], NOW);
  for (let i = 0; i < 10; i += 1) m = history.mergeStores([m, s, m], NOW);
  assert.equal(m.accounts.k.samples.length, 2);
});

test('a folder that held two accounts is never joined to another', () => {
  const s = history.mergeStores([storeWith('c:\\old', [[NOW - H, 10, NOW + H, 5, NOW + 24 * H]])], NOW);
  s.ids = history.addIds({ 'c:\\old': 'a|o' }, { 'c:\\old': 'b|o', 'd:\\new': 'b|o' });
  assert.deepEqual(Object.keys(history.fold(s, ['d:\\new'], NOW).accounts), ['c:\\old']);
  assert.equal(history.mergeStores([s, { accounts: {}, ids: { 'c:\\old': 'b|o' } }], NOW).ids['c:\\old'], 'mixed', 'for good');
});

test('a damaged file is set aside and the backup is used; a busy file is not overwritten', () => {
  const f = path.join(tmp(), 'h.json');
  const ok = (x) => shared.isObject(x);
  shared.update(f, ok, () => ({ n: 1 }));
  shared.update(f, ok, () => ({ n: 2 })); // makes the backup
  fs.writeFileSync(f, '{"n":');
  assert.deepEqual(shared.update(f, ok, (c) => ({ ...c, seen: true })), { n: 1, seen: true });
  assert.ok(fs.readdirSync(path.dirname(f)).some((n) => n.includes('.damaged-')), 'the damaged file is kept');
  fs.writeFileSync(`${f}.lock`, 'other');
  assert.throws(() => shared.locked(f, () => {}, 50), /busy/);
  const old = new Date(Date.now() - 60e3);
  fs.utimesSync(`${f}.lock`, old, old);
  assert.equal(shared.locked(f, () => 7, 500), 7, 'a lock left by a crash is taken back');
  assert.equal(fs.existsSync(`${f}.lock`), false);
});

test('several windows saving at the same time lose nothing', async () => {
  const f = path.join(tmp(), 'state.json');
  const code = `const s=require(${JSON.stringify(path.join(__dirname, '..', 'shared.js'))});for(let i=0;i<25;i++){for(;;){try{s.update(${JSON.stringify(f)},s.isObject,c=>({...c,[process.argv[1]+'-'+i]:1}));break}catch(e){if(!/busy/.test(e.message))throw e}}}`;
  const codes = await Promise.all(['a', 'b', 'c', 'd'].map((n) => new Promise((r) => spawn(process.execPath, ['-e', code, n], { stdio: 'inherit' }).on('exit', r))));
  assert.deepEqual(codes, [0, 0, 0, 0]);
  assert.equal(Object.keys(shared.readJson(f)).length, 100);
});

test('values set by one window are seen by another, and change from what they are now', () => {
  const f = path.join(tmp(), 'state.json');
  const a = shared.values(f);
  const b = shared.values(f);
  a.set('list', () => [1]);
  assert.deepEqual(b.get('list'), [1]);
  b.set('list', (cur) => [...cur, 2]);
  a.set('list', (cur) => [...cur, 3]);
  assert.deepEqual(b.get('list'), [1, 2, 3]);
});

test("another editor's auto-starts join the list once per window", () => {
  const list = autostart.join([{ key: 'k', start: NOW }], [{ key: 'k', start: NOW + 40 * 60e3 }, { key: 'k', start: NOW + 5 * H }, { key: 'x', start: NOW }]);
  assert.equal(list.length, 3);
  assert.equal(autostart.join([], [{ key: 'k', start: NOW }, { key: 'k', start: NOW + 5 * H }, { key: 'k', start: NOW + 10 * H }], [{ key: 'k', start: NOW + 5 * H + 60e3 }], NOW).length, 1, 'past and unticked ones stay out');
});
