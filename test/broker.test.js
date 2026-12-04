const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const broker = require('../broker');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'broker-test-'));
const fast = { pollMs: 20, beatMs: 50 };

test('one holder at a time, and waiters are served first come, first served', async () => {
  const dir = tmp();
  const order = [];
  const first = await broker.acquire('chrome', { dir, owner: 'a', ...fast });
  const waits = [];
  const b = broker.acquire('chrome', { dir, owner: 'b', ...fast, onWait: (w) => waits.push(w.ahead) }).then((l) => (order.push('b'), l));
  await new Promise((r) => setTimeout(r, 30));
  const c = broker.acquire('chrome', { dir, owner: 'c', ...fast }).then((l) => (order.push('c'), l));
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(order, [], 'nobody gets in while a holds the lock');
  const s = broker.status('chrome', { dir });
  assert.equal(s.holder.owner, 'a');
  assert.deepEqual(s.queue.map((q) => q.owner), ['b', 'c']);
  first.release();
  const lb = await b;
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(order, ['b'], 'c still waits behind b');
  lb.release();
  (await c).release();
  assert.deepEqual(order, ['b', 'c']);
  assert.equal(waits[0], 1, 'b was told one task is ahead of it');
  assert.deepEqual(broker.status('chrome', { dir }), { holder: null, queue: [] });
});

test('release is safe to call twice and never removes a lock someone else holds', async () => {
  const dir = tmp();
  const a = await broker.acquire('p', { dir, ...fast });
  a.release();
  const b = await broker.acquire('p', { dir, owner: 'b', ...fast });
  a.release();
  assert.equal(broker.status('p', { dir }).holder.owner, 'b');
  b.release();
});

test('a lock left by a process that died is taken back at once', async () => {
  const dir = tmp();
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},10)']);
  await new Promise((r) => child.on('exit', r));
  const lockDir = path.join(dir, 'p');
  fs.mkdirSync(path.join(lockDir, 'queue'), { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'lock.json'), JSON.stringify({ id: 'x', owner: 'ghost', pid: child.pid, host: os.hostname() }));
  const t = Date.now();
  const l = await broker.acquire('p', { dir, ...fast });
  assert.ok(Date.now() - t < 1000);
  l.release();
});

test('a lock nobody touched for staleMs is taken back', async () => {
  const dir = tmp();
  const lockDir = path.join(dir, 'p');
  fs.mkdirSync(path.join(lockDir, 'queue'), { recursive: true });
  const f = path.join(lockDir, 'lock.json');
  fs.writeFileSync(f, JSON.stringify({ id: 'x', owner: 'other-pc' }));
  const old = new Date(Date.now() - 10000);
  fs.utimesSync(f, old, old);
  const l = await broker.acquire('p', { dir, staleMs: 5000, ...fast });
  l.release();
});

test('a live holder keeps the lock past staleMs because it keeps touching it', async () => {
  const dir = tmp();
  const a = await broker.acquire('p', { dir, staleMs: 150, pollMs: 20, beatMs: 30 });
  await assert.rejects(broker.acquire('p', { dir, staleMs: 150, pollMs: 20, beatMs: 30, maxWaitMs: 400 }), (e) => e.code === 'BUSY');
  a.release();
  assert.deepEqual(broker.status('p', { dir }).queue, [], 'the waiter that gave up left no ticket');
});

test('waiting can be cancelled', async () => {
  const dir = tmp();
  const a = await broker.acquire('p', { dir, ...fast });
  const ac = new AbortController();
  const w = broker.acquire('p', { dir, ...fast, signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(w, (e) => e.code === 'ABORTED');
  a.release();
  assert.deepEqual(broker.status('p', { dir }), { holder: null, queue: [] });
});

test('lock names are made safe for folder names', () => {
  assert.equal(broker.safeName('Personal'), 'personal');
  assert.equal(broker.safeName('../x y'), '.._x_y');
  assert.equal(broker.safeName(''), 'default');
});

test('status only reports: it never deletes a stale lock or ticket', () => {
  const dir = tmp();
  const lockDir = path.join(dir, 'p');
  fs.mkdirSync(path.join(lockDir, 'queue'), { recursive: true });
  const f = path.join(lockDir, 'lock.json');
  fs.writeFileSync(f, JSON.stringify({ id: 'x', owner: 'old' }));
  const old = new Date(Date.now() - 120000);
  fs.utimesSync(f, old, old);
  assert.equal(broker.status('p', { dir }).holder, null);
  assert.ok(fs.existsSync(f));
});

test('a lock whose process (or its work process) lives is kept even when not touched for a while', () => {
  const dir = tmp();
  const f = path.join(dir, 'lock.json');
  const old = new Date(Date.now() - 120000);
  fs.writeFileSync(f, JSON.stringify({ id: 'x', pid: process.pid, host: os.hostname() }));
  fs.utimesSync(f, old, old);
  assert.equal(broker.isStale(f, 60000), false, 'its own process is alive (laptop woke from sleep)');
  fs.writeFileSync(f, JSON.stringify({ id: 'x', pid: 999999, childPid: process.pid, host: os.hostname() }));
  fs.utimesSync(f, old, old);
  assert.equal(broker.isStale(f, 60000), false, 'the server died but its browsing run still lives');
  fs.writeFileSync(f, JSON.stringify({ id: 'x', pid: 999999, childPid: 999998, host: os.hostname() }));
  assert.equal(broker.isStale(f, 60000), true);
});

test('clearing a stale lock never removes a fresh one', () => {
  const dir = tmp();
  const f = path.join(dir, 'lock.json');
  fs.writeFileSync(f, JSON.stringify({ id: 'fresh', pid: process.pid, host: os.hostname() }));
  broker.clearStaleLock(f, 60000);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).id, 'fresh');
  fs.writeFileSync(f, JSON.stringify({ id: 'dead', pid: 999999, host: os.hostname() }));
  broker.clearStaleLock(f, 60000);
  assert.equal(fs.existsSync(f), false);
  assert.deepEqual(fs.readdirSync(dir), [], 'nothing left aside');
});

test('note adds fields to a held lock', async () => {
  const dir = tmp();
  const l = await broker.acquire('p', { dir, ...fast });
  l.note({ childPid: 1234 });
  assert.equal(broker.status('p', { dir }).holder.childPid, 1234);
  l.release();
});
