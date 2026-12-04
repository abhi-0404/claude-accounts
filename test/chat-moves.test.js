// Every chat in a window must run on the window's account: which tabs get reopened after a switch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

const run = (sessionId, configDir) => ({ pid: 1, sessionId, cwd: 'D:\\p', entrypoint: 'claude-vscode', configDir });
const chat = (id) => ({ id, title: id, titles: [id], cwd: 'D:\\p' });
const ARA = 'D:\\acc\\ara';
const ABHI = 'D:\\acc\\abhishek';

test('an empty new-chat tab started on the old account is reopened (the Kiroween case)', () => {
  assert.deepEqual(lib.planChatMoves([null], [run('s1', ABHI)], ARA), { moves: [{ reopen: 's1' }], unsure: 0 });
});

test('a chat already on the window account is left alone', () => {
  const got = lib.planChatMoves([chat('a'), null], [run('a', ARA), run('b', 'D:\\ACC\\Ara\\')], ARA);
  assert.deepEqual(got, { moves: [null, null], unsure: 0 });
});

test('a matched chat on another account is reopened on its own id', () => {
  const got = lib.planChatMoves([chat('a'), chat('b')], [run('a', ARA), run('b', ABHI)], ARA);
  assert.deepEqual(got, { moves: [null, { reopen: 'b' }], unsure: 0 });
});

test('a tab whose matched chat is not running is never given another chat', () => {
  // A restored tab whose Claude has not started yet, or a title mismatch: guessing would swap its chat.
  assert.deepEqual(lib.planChatMoves([chat('stale')], [run('x', ABHI)], ARA), { moves: [null], unsure: 1 });
  assert.deepEqual(lib.planChatMoves([chat('stale'), null], [run('x', ABHI)], ARA), { moves: [null, { reopen: 'x' }], unsure: 0 });
});

test('new-chat tabs are paired only when it is certain', () => {
  // Two new-chat tabs, one wrong chat: which tab is it? Not guessed.
  assert.deepEqual(lib.planChatMoves([null, null], [run('x', ABHI)], ARA), { moves: [null, null], unsure: 1 });
  // One new-chat tab, a wrong chat and an unclaimed right chat: the tab may be the right one. Not guessed.
  assert.deepEqual(lib.planChatMoves([null], [run('x', ABHI), run('y', ARA)], ARA), { moves: [null], unsure: 1 });
  // Two new-chat tabs, both wrong: both move.
  assert.deepEqual(lib.planChatMoves([null, null], [run('x', ABHI), run('z', ABHI)], ARA), { moves: [{ reopen: 'x' }, { reopen: 'z' }], unsure: 0 });
});

test('nothing running on another account: nothing moves', () => {
  assert.deepEqual(lib.planChatMoves([null, chat('a')], [], ARA), { moves: [null, null], unsure: 0 });
});

test('the default login ("") and ~/.claude are the same account', () => {
  const home = path.join(os.homedir(), '.claude');
  assert.deepEqual(lib.planChatMoves([null], [run('a', home)], ''), { moves: [null], unsure: 0 });
  assert.deepEqual(lib.planChatMoves([null], [run('a', '')], home), { moves: [null], unsure: 0 });
});

test('two tabs never reopen the same chat, and a chat running on both accounts is left alone', () => {
  assert.deepEqual(lib.planChatMoves([chat('b'), chat('b')], [run('b', ABHI)], ARA).moves, [{ reopen: 'b' }, null]);
  // Just reopened: the old process lingers a moment next to the new one.
  assert.deepEqual(lib.planChatMoves([chat('b')], [run('b', ABHI), run('b', ARA)], ARA).moves, [null]);
});

test('startedBy: only processes this window started, through a relay, count', () => {
  const parents = new Map([
    [30, 20], // claude.exe <- claude-relay.exe
    [20, 10], // relay <- this extension host
    [31, 21], // another window's claude
    [21, 11],
  ]);
  assert.equal(lib.startedBy(30, 10, parents), true);
  assert.equal(lib.startedBy(31, 10, parents), false);
  assert.equal(lib.startedBy(99, 10, parents), false, 'unknown pid (or a reused one) is not ours');
  assert.equal(lib.startedBy(30, 10, new Map()), false);
});

test('processParents lists this process under its parent', async () => {
  const parents = await lib.processParents();
  assert.equal(parents.get(process.pid), process.ppid);
});

test('liveSessions reads sessions/<pid>.json per login folder and skips dead or broken ones; sessionStatus reads one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-live-'));
  try {
    const a = path.join(root, 'ara');
    const b = path.join(root, 'abhishek');
    for (const d of [a, b]) fs.mkdirSync(path.join(d, 'sessions'), { recursive: true });
    const write = (d, pid, extra = {}) => fs.writeFileSync(path.join(d, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: `s${pid}`, cwd: 'D:\\p', entrypoint: 'claude-vscode', ...extra }));
    write(a, 11, { status: 'busy' });
    write(b, 22);
    write(b, 33); // dead
    fs.writeFileSync(path.join(b, 'sessions', '44.json'), '{broken');
    fs.writeFileSync(path.join(b, 'sessions', '55.key'), 'x');
    const got = lib.liveSessions([a, b, a, path.join(root, 'missing')], (pid) => pid !== 33);
    assert.deepEqual(got.map((s) => [s.sessionId, s.configDir]).sort(), [['s11', a], ['s22', b]]);
    assert.equal(lib.sessionStatus(a, 11), 'busy');
    assert.equal(lib.sessionStatus(a, 999), '');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('chatFile finds a transcript by id in any project folder', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-chatfile-'));
  try {
    fs.mkdirSync(path.join(root, 'd--p'), { recursive: true });
    fs.writeFileSync(path.join(root, 'd--p', 'abc.jsonl'), '{}\n');
    assert.equal(lib.chatFile(root, 'abc'), path.join(root, 'd--p', 'abc.jsonl'));
    assert.equal(lib.chatFile(root, 'nope'), null);
    assert.equal(lib.chatFile(path.join(root, 'missing'), 'abc'), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pidAlive: this process runs, a free id does not', () => {
  assert.equal(lib.pidAlive(process.pid), true);
  assert.equal(lib.pidAlive(2 ** 30), false);
});
