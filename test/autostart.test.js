const test = require('node:test');
const assert = require('node:assert/strict');
const a = require('../autostart');
const history = require('../history');

const NOW = Date.UTC(2026, 0, 1, 12, 0);
const MIN = 60e3;
const H = 60 * MIN;

test('a schedule is added once, in time order, and only if it makes sense', () => {
  let { list, error } = a.add([], { key: 'k', start: NOW + 5 * H }, NOW);
  assert.equal(error, null);
  ({ list } = a.add(list, { key: 'k', start: NOW + 5 * H }, NOW));
  assert.equal(list.length, 1, 'the same one is not added twice');
  ({ list } = a.add(list, { key: 'k', start: NOW + 1 * H }, NOW));
  assert.deepEqual(list.map((x) => x.start), [NOW + H, NOW + 5 * H]);
  assert.equal(a.add(list, { key: 'k', start: NOW - 1 }, NOW).error, 'past');
  assert.equal(a.add(list, { key: 'k', start: NOW + 30 * 24 * H }, NOW).error, 'too far ahead');
  assert.equal(a.add(list, { start: NOW + H }, NOW).error, 'invalid');
  assert.equal(a.add(list, { key: 'k', start: 'soon' }, NOW).error, 'invalid');
});

test('there is no limit on how many are scheduled', () => {
  let list = [];
  for (let i = 1; i <= 30; i += 1) ({ list } = a.add(list, { key: 'k', start: NOW + i * 5 * H }, NOW));
  assert.equal(list.length, 30);
});

test('an alert fills every window left, except passed, overlapping and unticked ones', () => {
  const slots = [{ start: NOW, current: true }, { start: NOW + 2 * H }, { start: NOW + 7 * H }, { start: NOW + 12 * H }, { start: NOW + 17 * H, partial: true }];
  const declined = [{ key: 'k', start: NOW + 12 * H + 20 * MIN }];
  const { list, added } = a.fill([{ key: 'k', start: NOW + 7 * H + 3 * MIN }, { key: 'other', start: NOW + 2 * H }], declined, 'k', slots, NOW);
  assert.deepEqual(added.map((x) => x.start), [NOW + 2 * H, NOW + 17 * H]);
  assert.equal(list.filter((x) => x.key === 'k').length, 3, 'the existing one near 7h was kept, not doubled');
});

test('windows that drift between refreshes are not added again', () => {
  const at = (now) => [1, 2, 3].map((i) => ({ start: now + i * 5 * H }));
  let { list } = a.fill([], [], 'k', at(NOW), NOW);
  assert.equal(list.length, 3);
  ({ list } = a.fill(list, [], 'k', at(NOW + 40 * MIN), NOW + 40 * MIN));
  assert.equal(list.length, 3);
});

test('unticking is remembered until ticked again, and old ones are dropped', () => {
  const d = a.decline([], { key: 'k', start: NOW + 5 * H }, false, NOW);
  assert.equal(d.length, 1);
  assert.equal(a.fill([], d, 'k', [{ start: NOW + 5 * H + 30 * MIN }], NOW).added.length, 0);
  assert.deepEqual(a.decline(d, { key: 'k', start: NOW + 5 * H }, true, NOW), []);
  assert.deepEqual(a.decline(d, { key: 'x', start: NOW }, false, NOW + 11 * H).map((x) => x.key), ['x']);
});

test('a schedule runs once when due, one missed by less than a window is still due, a longer-missed one is dropped', () => {
  const list = [{ key: 'k', start: NOW - 2 * MIN }, { key: 'k', start: NOW - 30 * MIN }, { key: 'k', start: NOW - 6 * H }, { key: 'k', start: NOW + 3 * H }];
  assert.deepEqual(a.due(list, NOW).map((x) => x.start).sort(), [NOW - 30 * MIN, NOW - 2 * MIN]);
  assert.deepEqual(a.missed(list, NOW).map((x) => x.start), [NOW - 6 * H]);
  const { send, drop } = a.pickDue(list, NOW);
  assert.deepEqual(send.map((x) => x.start), [NOW - 2 * MIN], 'one message per account: the latest');
  assert.deepEqual(drop.map((x) => x.start), [NOW - 30 * MIN]);
  assert.equal(a.late({ start: NOW - 2 * MIN }, NOW), false);
  assert.equal(a.late({ start: NOW - 30 * MIN }, NOW), true);
  assert.equal(a.next(list, NOW).start, NOW + 3 * H);
  const after = drop.reduce((l, x) => a.remove(l, x), a.remove(list, send[0]));
  assert.equal(a.due(after, NOW).length, 0, 'once it ran it is gone');
});

test('nothing is sent when a window is already running or the account is signed out', () => {
  const running = { session: { percent: 10, resetsAt: new Date(NOW + 2 * H).toISOString() } };
  assert.match(a.skipReason(running, true, NOW), /already running/);
  assert.equal(a.skipReason({ session: { percent: 0, resetsAt: null } }, true, NOW), null);
  assert.equal(a.skipReason({ session: { percent: 5, resetsAt: new Date(NOW - H).toISOString() } }, true, NOW), null);
  assert.equal(a.skipReason(null, true, NOW), null);
  assert.equal(a.skipReason(running, false, NOW), 'signed out');
});

test('the message is tiny, cheap and leaves no chat behind', () => {
  const args = a.messageArgs();
  assert.deepEqual(args.slice(0, 2), ['-p', 'hi']);
  assert.ok(args.includes('haiku'));
  assert.ok(args.includes('--no-session-persistence'));
  // Nothing a chat normally loads: no tools, connectors, skills or settings.
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(args[args.indexOf('--setting-sources') + 1], '');
  assert.ok(args.includes('--strict-mcp-config'));
});

test('session windows run back to back from now to the weekly reset', () => {
  // Session resets in 2h; the week resets in 26h: current window, then 5h windows from 2h on.
  const plan = {
    session: { percent: 51, resetsAt: new Date(NOW + 2 * H).toISOString() },
    weekly: { percent: 11, resetsAt: new Date(NOW + 26 * H).toISOString() },
  };
  const al = history.weeklyAlert(plan, 0.12, NOW, { sessionsPerDay: 1, avgUse: 30, learned: true });
  assert.ok(al, 'an alert is expected here');
  const s = al.slots;
  assert.equal(s[0].current, true);
  assert.equal(s[0].start, NOW);
  assert.equal(s[0].end, NOW + 2 * H);
  assert.equal(s[0].left, 49);
  assert.equal(s[1].start, NOW + 2 * H);
  assert.equal(s[1].end, NOW + 7 * H);
  assert.equal(s[2].start, NOW + 7 * H);
  for (let i = 1; i < s.length; i += 1) assert.equal(s[i].start, s[i - 1].end, 'windows are back to back');
  assert.ok(s.at(-1).end <= NOW + 26 * H, 'nothing runs past the reset');
  assert.ok(s.every((x) => x.end - x.start >= H), 'slivers under an hour are left out');
});

test('with no window running, slots start now', () => {
  const plan = {
    session: { percent: 0, resetsAt: null },
    weekly: { percent: 10, resetsAt: new Date(NOW + 30 * H).toISOString() },
  };
  const al = history.weeklyAlert(plan, 0.12, NOW, { sessionsPerDay: 1, avgUse: 20, learned: true });
  assert.ok(al);
  assert.equal(al.slots[0].start, NOW);
  assert.equal(al.slots[0].current, undefined);
});

test('a schedule matches its window even when the reset time drifts by seconds or minutes', () => {
  let { list } = a.add([], { key: 'k', start: NOW + 5 * H }, NOW);
  ({ list } = a.add(list, { key: 'k', start: NOW + 5 * H + 40e3 }, NOW));
  assert.equal(list.length, 1, 'a drifted start is the same window');
  assert.equal(a.remove(list, { key: 'k', start: NOW + 5 * H + 3 * MIN }).length, 0, 'cancelling uses the same tolerance');
  ({ list } = a.add(list, { key: 'k', start: NOW + 5 * H + 20 * MIN }, NOW));
  assert.equal(list.length, 2, 'a different window is kept');
  ({ list } = a.add(list, { key: 'other', start: NOW + 5 * H }, NOW));
  assert.equal(list.length, 3, 'another account is separate');
});

test('the demo plan always raises an alert with windows', () => {
  const al = history.weeklyAlert(history.demoPlan(NOW), 0.12, NOW, { sessionsPerDay: 1.2, avgUse: 30, learned: true });
  assert.ok(al);
  assert.ok(al.slots.length >= 4);
  assert.equal(al.slots[0].current, true);
});

test('a window listed twice by an older build is merged into one', () => {
  const messy = [
    { key: 'k', start: NOW + 5 * H },
    { key: 'k', start: NOW + 5 * H + MIN },
    { key: 'k', start: NOW + 10 * H },
    { key: 'k', start: NOW + 10 * H + MIN },
    { key: 'other', start: NOW + 5 * H },
    null,
    { key: 'k', start: 'x' },
  ];
  const clean = a.normalize(messy);
  assert.equal(clean.length, 3);
  assert.deepEqual(clean.filter((x) => x.key === 'k').map((x) => x.start), [NOW + 5 * H, NOW + 10 * H]);
  assert.deepEqual(a.normalize(undefined), []);
});

test('it fires just after the window opens, not before', () => {
  const list = [{ key: 'k', start: NOW }];
  assert.equal(a.due(list, NOW + 10e3).length, 0, 'not at the very start');
  assert.equal(a.due(list, NOW + a.FIRE_DELAY_MS).length, 1, 'once the short delay has passed');
  assert.equal(a.next(list, NOW + 10e3).start, NOW, 'still waiting during the delay');
  assert.equal(a.next(list, NOW + a.FIRE_DELAY_MS + 1), null);
});

test('window times are whole minutes and do not wobble between checks', () => {
  const mk = (jitterMs) => ({
    session: { percent: 61, resetsAt: new Date(NOW + 2 * H + jitterMs).toISOString() },
    weekly: { percent: 13, resetsAt: new Date(NOW + 26 * H + 30 * MIN + jitterMs).toISOString() },
  });
  const pace = { sessionsPerDay: 1, avgUse: 30, learned: true };
  const first = history.weeklyAlert(mk(-150), 0.12, NOW, pace).slots;
  const second = history.weeklyAlert(mk(+150), 0.12, NOW, pace).slots;
  assert.deepEqual(first.map((s) => [s.start, s.end]), second.map((s) => [s.start, s.end]));
  for (const s of first.slice(1)) assert.equal(s.start % 60000, 0);
});

test('with a session running, auto-ticked windows follow its real windows; your own ticks stay put', () => {
  const list = [{ key: 'k', start: NOW + 5 * H, auto: true }, { key: 'k', start: NOW + 10 * H, auto: true }, { key: 'k', start: NOW + 15 * H }];
  const slots = [{ start: NOW, current: true }, { start: NOW + 3 * H }, { start: NOW + 8 * H }, { start: NOW + 13 * H }];
  const r = a.fill(list, [], 'k', slots, NOW, { anchored: true });
  assert.equal(r.moved, 2);
  assert.deepEqual(r.list.map((x) => [x.start / H - NOW / H, Boolean(x.auto)]), [[3, true], [8, true], [15, false]]);
  assert.deepEqual(r.added.map((x) => x.start), [], '13h is covered by your own 15h tick');
  const drift = a.fill(list, [], 'k', slots, NOW);
  assert.equal(drift.moved, 0, 'without a session nothing moves');
});

test('auto-start every account: the next window is set right away when none runs, or at the end of the running one', () => {
  const running = { session: { percent: 20, resetsAt: new Date(NOW + 2 * H).toISOString() }, weekly: { percent: 40 } };
  const r = a.roll([], [{ key: 'idle', plan: { session: { percent: 0, resetsAt: null } } }, { key: 'busy', plan: running }], [], NOW);
  assert.deepEqual(r.added.map((x) => [x.key, x.start]), [['idle', NOW + 1000], ['busy', NOW + 2 * H]]);
  assert.ok(r.list.every((x) => x.auto));
  assert.equal(a.roll(r.list, [{ key: 'idle' }, { key: 'busy', plan: running }], [], NOW + MIN).added.length, 0, 'one at a time: nothing twice');
});

test('auto-start every account: waits 5 hours after its own message, skips a full week, a recent failure and an unticked window', () => {
  const sent = { at: NOW - H, ok: true };
  assert.deepEqual(a.roll([], [{ key: 'k', tried: sent }], [], NOW).added.map((x) => x.start), [NOW + 4 * H], 'Claude has not reported the new window yet');
  const full = { weekly: { percent: 100, resetsAt: new Date(NOW + 24 * H).toISOString() } };
  assert.equal(a.roll([], [{ key: 'k', plan: full }], [], NOW).added.length, 0);
  assert.equal(a.roll([], [{ key: 'k', tried: { at: NOW - H, ok: false } }], [], NOW).added.length, 0);
  assert.equal(a.roll([], [{ key: 'k', tried: { at: NOW - 4 * H, ok: false } }], [], NOW).added.length, 1, 'tried again later');
  assert.equal(a.roll([], [{ key: 'k' }], [{ key: 'k', start: NOW }], NOW).added.length, 0);
});

test('auto-start every account: once Claude reports the real end of the window, the guessed entry moves to it', () => {
  const sent = { at: NOW, ok: true };
  let list = a.roll([], [{ key: 'k', tried: sent }], [], NOW).list;
  assert.deepEqual(list.map((x) => x.start), [NOW + 5 * H], 'a guess: 5 hours after the answer');
  const real = NOW - 7 * MIN + 5 * H; // Claude began the window on the 10-minute mark before the message
  const plan = { session: { percent: 1, resetsAt: new Date(real).toISOString() } };
  list = a.roll(list, [{ key: 'k', plan, tried: sent }], [], NOW + MIN).list;
  assert.deepEqual(list.map((x) => x.start), [real]);
  assert.equal(a.roll(list, [{ key: 'k', plan, tried: sent }], [], NOW + 2 * MIN).added.length, 0, 'settled');
});

test('reflow after an on-time send changes nothing; after a send that crossed a 10-minute mark it moves the next one', () => {
  const list = [{ key: 'k', start: NOW + 5 * H }];
  assert.deepEqual(a.reflow(list, 'k', NOW).map((x) => x.start), [NOW + 5 * H]);
  assert.deepEqual(a.reflow(list, 'k', NOW + 4 * MIN).map((x) => x.start), [NOW + 5 * H + 4 * MIN]);
});

test('no second message while our own one just began a window, but the next one goes out on time', () => {
  const tried = { at: NOW, ok: true };
  assert.match(a.skipReason(null, true, NOW + MIN, tried), /moment ago/);
  assert.equal(a.skipReason(null, true, NOW + 5 * H - 9 * MIN, tried), null, 'next window: the real end is up to 10 minutes before the guess');
  assert.equal(a.skipReason(null, true, NOW + MIN, { at: NOW, ok: false }), null);
});

test('an answer with an error counts as a failure', () => {
  assert.match(a.answerError('{"type":"result","is_error":true,"result":"Weekly limit reached"}').message, /Weekly limit/);
  assert.equal(a.answerError('{"type":"result","is_error":false,"result":"ok"}'), null);
  assert.equal(a.answerError('not json'), null);
});

test('roll: a reported running window beats an old failure; tiny differences do not move the entry; an unticked window covers 5 hours', () => {
  const plan = { session: { percent: 1, resetsAt: new Date(NOW + 3 * H).toISOString() } };
  assert.deepEqual(a.roll([], [{ key: 'k', plan, tried: { at: NOW - H, ok: false } }], [], NOW).added.map((x) => x.start), [NOW + 3 * H]);
  const list = [{ key: 'k', start: NOW + 3 * H + 160, auto: true }];
  assert.equal(a.roll(list, [{ key: 'k', plan }], [], NOW).added.length, 0, '160 ms apart: left alone');
  assert.equal(a.roll([], [{ key: 'k' }], [{ key: 'k', start: NOW - 3 * H }], NOW).added.length, 0, 'unticked 3 hours ago: still inside that window');
  assert.equal(a.roll([], [{ key: 'k' }], [{ key: 'k', start: NOW - 5 * H - MIN }], NOW).added.length, 1, 'after it: started again');
});

// ---------- what a review of the background runner found ----------

test('skipReason: a check made after our message that shows no window means the message started none', () => {
  const now = Date.UTC(2026, 11, 22, 12, 0);
  const tried = { at: now - 30 * 60e3, ok: true };
  assert.match(a.skipReason({ fetchedAt: now - 40 * 60e3, session: null }, true, now, tried), /moment ago/, 'a copy older than the message says nothing');
  assert.equal(a.skipReason({ fetchedAt: now - 10 * 60e3, session: null }, true, now, tried), null);
  assert.equal(a.skipReason({ fetchedAt: now - 10 * 60e3, session: { resetsAt: new Date(now - 60e3).toISOString() } }, true, now, tried), null);
  assert.match(a.skipReason({ fetchedAt: now - 10 * 60e3, session: { resetsAt: new Date(now + 3600e3).toISOString() } }, true, now, tried), /already running/);
  assert.match(a.skipReason(null, true, now, tried), /moment ago/);
});

test('skipReason: a message being sent blocks for 3 minutes; an older unfinished one does not', () => {
  const now = Date.UTC(2026, 11, 22, 12, 0);
  assert.match(a.skipReason(null, true, now, { at: now - 60e3, ok: null, pending: true }), /being sent/);
  assert.equal(a.skipReason(null, true, now, { at: now - 4 * 60e3, ok: null, pending: true }), null);
});

test('roll: a message that could not be sent is retried after 10 minutes, a refused one after 3 hours, a pending one after 3 minutes', () => {
  const now = Date.UTC(2026, 11, 22, 12, 0);
  const at = (tried) => a.roll([], [{ key: 'k', plan: null, tried }], [], now).list.length;
  assert.equal(at({ at: now - 5 * 60e3, ok: false, transient: true }), 0);
  assert.equal(at({ at: now - 11 * 60e3, ok: false, transient: true }), 1);
  assert.equal(at({ at: now - 11 * 60e3, ok: false }), 0);
  assert.equal(at({ at: now - 3 * 3600e3 - 60e3, ok: false }), 1);
  assert.equal(at({ at: now - 60e3, ok: null, pending: true }), 0);
  assert.equal(at({ at: now - 4 * 60e3, ok: null, pending: true }), 1);
});
