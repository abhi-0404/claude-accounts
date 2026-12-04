// One Claude process per account at a time across windows (see once.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const broker = require('../broker');
const { once: onceAny, exclusive: exclusiveAny, loginChangedAt } = require('../once');

const locks = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-once-locks-'));
test.after(() => fs.rmSync(locks, { recursive: true, force: true }));
const once = (o) => onceAny({ lock: { dir: locks }, ...o });
const exclusive = (dir, owner, job) => exclusiveAny(dir, owner, job, { dir: locks });

const WINDOW = path.join(__dirname, 'fixtures', 'once-window.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function folder(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-once-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return d;
}
async function windows(t, mode) {
  const root = folder(t);
  const account = path.join(root, 'acc');
  fs.mkdirSync(account);
  fs.writeFileSync(path.join(account, 'login.json'), JSON.stringify({ key: 'k-old' }));
  fs.writeFileSync(path.join(account, 'server-key'), 'k-old');
  const start = String(Date.now() + 1200);
  const answers = await Promise.all(Array.from({ length: 5 }, () => new Promise((res, rej) => execFile(process.execPath, [WINDOW, root, account, mode, start], (e, out) => (e ? rej(e) : res(JSON.parse(out)))))));
  return { answers, login: JSON.parse(fs.readFileSync(path.join(account, 'login.json'), 'utf8')), runs: fs.readFileSync(path.join(account, 'runs'), 'utf8').length };
}

test('five windows waking at once renew an expired login once and stay signed in', async (t) => {
  const { answers, login, runs } = await windows(t, 'locked');
  assert.equal(runs, 1);
  assert.ok(login.key, 'the login is kept');
  assert.ok(answers.every((a) => a.loggedIn));
});

test('without the lock the same five windows sign the account out (what the lock is for)', async (t) => {
  const { runs } = await windows(t, 'open');
  assert.ok(runs > 1);
});

test('an answer is reused while new, and asked again when old or when the login changed', async (t) => {
  const dir = folder(t);
  let n = 0;
  const ask = (more) => once({ dir, configDir: dir, kind: 'status', maxAgeMs: 1000, job: async () => ({ n: ++n }), ...more });
  assert.deepEqual(await ask(), { n: 1 });
  assert.deepEqual(await ask(), { n: 1 });
  assert.deepEqual(await ask({ kind: 'usage' }), { n: 2 });
  fs.writeFileSync(path.join(dir, '.credentials.json'), '{}');
  fs.utimesSync(path.join(dir, '.credentials.json'), new Date(), new Date(Date.now() + 50));
  await sleep(80);
  const stamp = () => loginChangedAt(dir);
  assert.deepEqual(await ask({ stamp }), { n: 3 });
  assert.deepEqual(await ask({ stamp }), { n: 3 });
  fs.unlinkSync(path.join(dir, '.credentials.json')); // signed out
  assert.deepEqual(await ask({ stamp }), { n: 4 });
  await sleep(1100);
  assert.deepEqual(await ask({ stamp }), { n: 5 });
});

test('a failure is shared too, and a damaged answer is asked again', async (t) => {
  const dir = folder(t);
  let n = 0;
  const job = async () => {
    n += 1;
    throw new Error('no numbers');
  };
  await assert.rejects(once({ dir, configDir: dir, kind: 'usage', maxAgeMs: 60000, job }), /no numbers/);
  await assert.rejects(once({ dir, configDir: dir, kind: 'usage', maxAgeMs: 60000, job }), /no numbers/);
  assert.equal(n, 1);
  const f = path.join(dir, 'checks', fs.readdirSync(path.join(dir, 'checks'))[0]);
  fs.writeFileSync(f, '{"at":');
  await assert.rejects(once({ dir, configDir: dir, kind: 'usage', maxAgeMs: 60000, job }), /no numbers/);
  assert.equal(n, 2);
});

test('the lock is held until Claude has really closed', async (t) => {
  const dir = folder(t);
  const order = [];
  await exclusive(dir, 'a', async ({ hold }) => {
    hold(sleep(400).then(() => order.push('closed')));
    order.push('answered');
  });
  await exclusive(dir, 'b', async () => order.push('next'));
  assert.deepEqual(order, ['answered', 'closed', 'next']);
});

test('a sign-in during a check is asked again, and an answer of one window only is not shared', async (t) => {
  const dir = folder(t);
  const cred = path.join(dir, '.credentials.json');
  let n = 0;
  const job = async () => {
    n += 1;
    const loggedIn = fs.existsSync(cred);
    if (n === 1) fs.writeFileSync(cred, '{}'); // the terminal sign-in, in the middle
    return { loggedIn };
  };
  const ask = () => once({ dir, configDir: dir, kind: 'status', maxAgeMs: 60000, stamp: () => loginChangedAt(dir), job });
  assert.deepEqual(await ask(), { loggedIn: true });
  assert.equal(n, 2);
  await ask();
  assert.equal(n, 2);
  let m = 0;
  const bad = () => once({ dir, configDir: dir, kind: 'usage', maxAgeMs: 60000, keep: (s) => !s.error, job: async () => ({ error: 'x', m: ++m }) });
  await bad();
  assert.equal((await bad()).m, 2);
});

test('after a sleep a lock in use is not taken from a running holder that touches it again', async (t) => {
  const dir = folder(t);
  const held = await broker.acquire('p', { dir, beatMs: 100, staleMs: 200, pollMs: 20 });
  const f = path.join(dir, 'p', 'lock.json');
  const old = new Date(Date.now() - 3600e3);
  fs.utimesSync(f, old, old);
  const id = JSON.parse(fs.readFileSync(f, 'utf8')).id;
  const next = broker.acquire('p', { dir, beatMs: 100, staleMs: 200, pollMs: 20, maxWaitMs: 5000 });
  await sleep(600);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).id, id, 'still held');
  held.release();
  (await next).release();
});
