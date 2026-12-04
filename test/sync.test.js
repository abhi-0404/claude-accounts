const test = require('node:test');
const assert = require('node:assert/strict');
const { sync, parseSettings } = require('../sync');

const A = { label: 'A', configDir: 'D:\\a' };
const B = { label: 'B', configDir: 'D:\\b' };
const N = { label: 'New', configDir: 'D:\\n' };
const KEYS = ['openChatsIn', 'liveUsage'];

/** Two editors and the shared record; run(name) is one sync, as at a start, a settings change or a file change. */
function world(code, kiro) {
  const w = { record: null, code: { accounts: code, values: {} }, kiro: { accounts: kiro, values: {} } };
  w.run = (n) => {
    for (let i = 0; i < 2; i += 1) {
      const r = sync(w.record, n, w[n], KEYS);
      w.record = JSON.parse(JSON.stringify(r.record));
      w[n] = { accounts: r.accounts, values: JSON.parse(JSON.stringify(r.values)) };
    }
  };
  w.both = () => ['code', 'kiro', 'code', 'kiro'].forEach(w.run);
  w.names = (n) => w[n].accounts.map((a) => a.label).join('');
  return w;
}

test('the first time, both lists are joined', () => {
  const w = world([A, B, N], [A, B]);
  w.both();
  assert.deepEqual(w.kiro.accounts, [A, B, N]);
  assert.deepEqual(w.code.accounts, [A, B, N]);
});

test('an account added, renamed, moved or removed in one editor changes in the other', () => {
  const w = world([A, B], [A, B]);
  w.both();
  w.code.accounts = [A, B, N];
  w.both();
  assert.equal(w.names('kiro'), 'ABNew');
  w.kiro.accounts = [N, { ...A, label: 'Z' }, B];
  w.run('kiro');
  w.run('code');
  assert.equal(w.names('code'), 'NewZB');
  w.kiro.accounts = w.kiro.accounts.filter((a) => a.label !== 'B');
  w.run('kiro');
  w.run('code');
  assert.equal(w.names('code'), 'NewZ');
  w.both();
  assert.equal(w.names('code') + w.names('kiro'), 'NewZNewZ', 'stays');
});

test('changes in both editors at the same time are both kept', () => {
  const w = world([A, B], [A, B]);
  w.both();
  w.code.accounts = [A, B, N];
  w.kiro.accounts = [B];
  w.both();
  assert.equal(w.names('code'), 'BNew');
  assert.equal(w.names('kiro'), 'BNew');
});

test('a window that has not applied a change yet does not undo it', () => {
  const w = world([A, B], [A, B]);
  w.both();
  w.code.accounts = [A, B, N];
  w.run('code');
  const r = sync(w.record, 'kiro', { accounts: [A, B], values: {} }, KEYS);
  const again = sync(r.record, 'kiro', { accounts: [A, B], values: {} }, KEYS);
  assert.equal(again.accounts.length, 3);
});

test('a missing list is not "all removed", an empty one is', () => {
  const w = world([A, B], [A, B]);
  w.both();
  w.kiro.accounts = undefined;
  w.both();
  assert.equal(w.names('code') + w.names('kiro'), 'ABAB');
  w.kiro.accounts = [];
  w.run('kiro');
  w.run('code');
  assert.equal(w.names('code'), '');
});

test('what is being applied is never taken for an edit, also when the other editor changes it back meanwhile', () => {
  const w = world([A], [A]);
  w.both();
  w.code.values = { openChatsIn: 'tab' };
  w.run('code');
  // Kiro starts applying: told the new value, and writes it, but has not agreed yet.
  const step = sync(w.record, 'kiro', w.kiro, KEYS);
  w.record = JSON.parse(JSON.stringify(step.record));
  w.kiro = { accounts: step.accounts, values: JSON.parse(JSON.stringify(step.values)) };
  w.code.values = { openChatsIn: 'claudeCode' };
  w.run('code');
  w.run('kiro');
  w.run('code');
  assert.equal(w.kiro.values.openChatsIn, 'claudeCode');
  assert.equal(w.code.values.openChatsIn, 'claudeCode');
  // The same with an account removed again before Kiro agreed.
  w.code.accounts = [A, N];
  w.run('code');
  const s2 = sync(w.record, 'kiro', w.kiro, KEYS);
  w.record = JSON.parse(JSON.stringify(s2.record));
  w.kiro.accounts = s2.accounts;
  w.code.accounts = [A];
  w.run('code');
  w.run('kiro');
  w.run('code');
  assert.equal(w.names('code') + w.names('kiro'), 'AA');
});

test('random edits in both editors always end the same, and nothing is lost that nobody removed', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let game = 0; game < 200; game += 1) {
    const w = world([A, B], [A, B]);
    w.both();
    const removed = new Set();
    const ever = new Set(['A', 'B']);
    for (let i = 0; i < 12; i += 1) {
      const n = rnd(2) ? 'code' : 'kiro';
      const list = w[n].accounts;
      if (rnd(3) === 0 && list.length > 1) {
        const gone = list[rnd(list.length)];
        removed.add(gone.label);
        w[n].accounts = list.filter((a) => a !== gone);
      } else if (rnd(2)) {
        const label = `n${game}-${i}`;
        ever.add(label);
        w[n].accounts = [...list, { label, configDir: label }];
      } else if (rnd(2)) {
        // half a step: told what to apply, and applied or not
        const r = sync(w.record, n, w[n], KEYS);
        w.record = JSON.parse(JSON.stringify(r.record));
        if (rnd(2)) w[n].accounts = r.accounts;
      } else w.run(n);
    }
    w.both();
    w.both();
    assert.deepEqual(w.code.accounts, w.kiro.accounts);
    for (const l of ever) if (!removed.has(l)) assert.ok(w.code.accounts.some((a) => a.label === l), `${l} lost in game ${game}`);
  }
});

test('settings.json is read with comments and trailing commas, and refused when it is broken', () => {
  assert.deepEqual(parseSettings('\uFEFF{ // c\n "a": "x // y, ]", /* z */ "b": [1, 2, ], // end\n}'), { a: 'x // y, ]', b: [1, 2] });
  assert.throws(() => parseSettings('{"a": 1'));
  assert.throws(() => parseSettings(''));
});

test('settings follow the last change, and going back to the default does too', () => {
  const w = world([A], [A]);
  w.code.values = { openChatsIn: 'claudeCode' };
  w.both();
  assert.equal(w.kiro.values.openChatsIn, 'claudeCode');
  w.kiro.values = { ...w.kiro.values, liveUsage: false };
  w.run('kiro');
  w.run('code');
  assert.equal(w.code.values.liveUsage, false);
  delete w.code.values.openChatsIn;
  w.run('code');
  w.run('kiro');
  assert.equal(w.kiro.values.openChatsIn, undefined);
  const before = JSON.stringify(w.record);
  w.both();
  assert.equal(JSON.stringify(w.record), before, 'nothing is rewritten when nothing changed');
});
