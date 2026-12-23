// The background auto-start runner (agent.js), run with fakes: no Claude is started and the real data folder is
// never touched (every test uses its own folder under the temp directory).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const agent = require('../agent');
const autostart = require('../autostart');
const lib = require('../lib');
const shared = require('../shared');

const MIN = 60e3;
const H = 60 * MIN;
const T0 = Date.UTC(2026, 11, 22, 10, 0);
const iso = (ms) => new Date(ms).toISOString();
const DIR = 'C:\\accounts\\a';
const KEY = lib.normalizeDir(DIR);

/** A run with a clock we move by hand, a real state file in a temp folder and a fake Claude. */
function rig(t, { plan = null, accounts = [{ label: 'Acc A', configDir: DIR }], values = { autoStartAll: true }, agentValue, execResult, dryRun = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const file = path.join(dir, 'state.json');
  const state = shared.values(file);
  state.set('settings', () => ({ accounts, values }));
  if (agentValue) state.set('agent', () => agentValue);
  const clock = { t: T0 };
  const r = {
    dir,
    file,
    state,
    clock,
    plan,
    said: [],
    sends: [],
    fetched: 0,
    fetchPlan: null,
  };
  r.deps = {
    now: () => clock.t,
    state,
    login: () => ({ expiresAt: T0 + 24 * H, hasTokens: true }),
    readPlan: async () => r.plan,
    fetchPlan: async () => {
      r.fetched += 1;
      return r.fetchPlan;
    },
    exclusive: (configDir, owner, job) => job({ child() {} }),
    exec: async (claudePath, args, env) => {
      r.sends.push({ claudePath, args, env });
      return execResult || { error: null, stdout: '{"type":"result","is_error":false,"result":"ok"}' };
    },
    claim: autostart.claim,
    locksDir: path.join(dir, 'locks'),
    sleep: async (ms) => {
      clock.t += ms;
    },
    env: { PATH: 'x', [lib.ENV_KEY]: 'C:\\other' },
    claudePath: 'claude-test',
    dryRun,
    noFetch: false,
    say: (m) => r.said.push(m),
    trace: () => {},
  };
  r.list = () => autostart.normalize(state.get('autoStarts') || []);
  r.tried = () => state.get('autoStartTried') || {};
  return r;
}

test('an account with no running window gets its message: queued, waited for, then sent with its own login', async (t) => {
  const r = rig(t);
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 1);
  assert.equal(out.sent.length, 1);
  assert.deepEqual(r.sends[0].args, autostart.messageArgs());
  assert.equal(r.sends[0].claudePath, 'claude-test');
  assert.equal(r.sends[0].env[lib.ENV_KEY], DIR, 'the account whose window it starts');
  assert.equal(r.tried()[KEY].ok, true);
  assert.ok(r.clock.t > T0, 'it waited for the planned time');
});

test('the message runs with the account\'s login folder, and the rest of the environment is kept', async (t) => {
  const r = rig(t);
  r.deps.env = { [lib.ENV_KEY]: 'C:\\other', KEEP: '1' };
  await agent.runAgent(r.deps);
  assert.equal(r.sends[0].env.KEEP, '1');
  assert.equal(r.sends[0].env[lib.ENV_KEY], DIR);
});

test('a second run right after sends nothing more', async (t) => {
  const r = rig(t);
  await agent.runAgent(r.deps);
  r.clock.t += 5 * MIN;
  const again = await agent.runAgent(r.deps);
  r.clock.t += 5 * MIN;
  await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 1);
  assert.equal(again.sent.length, 0);
  const next = r.list()[0];
  assert.ok(next && next.start > r.clock.t + 4 * H, 'the next window is queued for when this one ends');
});

test('a running window is not touched: the next one is queued for its end', async (t) => {
  const end = T0 + 2 * H;
  const r = rig(t, { plan: { session: { percent: 10, resetsAt: iso(end) }, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } } });
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0);
  assert.equal(out.sent.length, 0);
  assert.equal(r.list().length, 1);
  assert.equal(r.list()[0].start, end);
  assert.equal(r.fetched, 0, 'nothing was due, so no usage was asked for');
});

test('an old entry that comes due while a window is already running is dropped without a message', async (t) => {
  const r = rig(t, { plan: { session: { percent: 10, resetsAt: iso(T0 + 2 * H) }, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } } });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runOnce(r.deps);
  assert.equal(r.sends.length, 0);
  assert.equal(out.skipped.length, 1);
  assert.match(out.skipped[0].reason, /already running/);
  assert.ok(!r.list().some((x) => x.start === T0 - 2 * MIN), 'it is one-shot: gone');
});

test('a used-up week sends nothing, even for an entry that is due', async (t) => {
  const r = rig(t, { plan: { session: null, weekly: { percent: 100, resetsAt: iso(T0 + 2 * 24 * H) } } });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0);
  assert.match(out.skipped[0].reason, /weekly/);
  assert.equal(r.list().length, 0, 'nothing is queued either');
});

test('the fresh usage wins over the saved copy: a window that began elsewhere stops the message', async (t) => {
  const r = rig(t, { plan: { session: null, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } } });
  r.fetchPlan = { fetchedAt: T0, session: { percent: 1, resetsAt: iso(T0 + 4 * H) }, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.fetched, 1);
  assert.equal(r.sends.length, 0);
});

test('an expired login is not started for a usage check, but the saved copy still decides', async (t) => {
  const r = rig(t);
  r.deps.login = () => ({ expiresAt: T0 - H, hasTokens: true });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.fetched, 0);
  assert.equal(r.sends.length, 1);
});

test('signed-out and busy logins are skipped', async (t) => {
  const r = rig(t);
  r.deps.login = () => ({ expiresAt: 0, hasTokens: false });
  await agent.runAgent(r.deps);
  r.deps.login = () => ({ unreadable: true });
  await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0);
  assert.equal(r.list().length, 0);
});

test('a message that fails is noted, and not retried at once', async (t) => {
  const r = rig(t, { execResult: { error: new Error('boom'), stdout: '' } });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 1);
  assert.equal(out.sent.length, 0);
  assert.equal(r.tried()[KEY].ok, false);
  r.clock.t += 5 * MIN;
  await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 1, 'tried again only after a while');
});

test('Claude answering with an error (a used-up limit) counts as a failure', async (t) => {
  const r = rig(t, { execResult: { error: null, stdout: '{"is_error":true,"result":"limit reached"}' } });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.tried()[KEY].ok, false);
});

test('a send another runner already claimed is left to it', async (t) => {
  const r = rig(t);
  const item = { key: KEY, start: T0 - 2 * MIN, auto: true };
  r.state.set('autoStarts', () => [item]);
  assert.equal(autostart.claim(r.deps.locksDir, item, T0), true); // an open editor got there first
  const out = await agent.runOnce(r.deps);
  assert.equal(r.sends.length, 0);
  assert.match(out.skipped[0].reason, /another runner/);
});

test('an entry of an account this runner does not know stays for the editor that lists it', async (t) => {
  const r = rig(t);
  const other = { key: 'c:\\accounts\\other', start: T0 - 2 * MIN, auto: true };
  r.state.set('autoStarts', () => [other]);
  await agent.runOnce(r.deps);
  assert.ok(r.list().some((x) => x.key === other.key));
  assert.equal(r.sends.length, 0);
});

test('a missed entry of a known account is dropped, not sent', async (t) => {
  const r = rig(t);
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 6 * H, auto: true }]);
  const out = await agent.runOnce(r.deps);
  assert.equal(out.removed.length, 1);
  assert.equal(r.sends.length, 0);
  assert.ok(!r.list().some((x) => x.start === T0 - 6 * H));
});

test('dry run decides but sends nothing and writes nothing', async (t) => {
  const r = rig(t, { dryRun: true });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  const before = fs.readFileSync(r.file, 'utf8');
  const files = fs.readdirSync(r.dir).sort();
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0);
  assert.equal(out.sent.length, 0);
  assert.equal(fs.readFileSync(r.file, 'utf8'), before, 'state.json is untouched');
  assert.deepEqual(fs.readdirSync(r.dir).sort(), files, 'no lock or log file was made');
  assert.ok(r.said.some((m) => /would send/.test(m)), r.said.join('\n'));
});

test('dry run with nothing queued says what it would queue', async (t) => {
  const r = rig(t, { dryRun: true });
  const before = fs.readFileSync(r.file, 'utf8');
  await agent.runAgent(r.deps);
  assert.ok(r.said.some((m) => /would queue/.test(m)));
  assert.equal(fs.readFileSync(r.file, 'utf8'), before);
});

test('it does nothing when the extension turned it off, or auto-start of every account is off', async (t) => {
  const off = rig(t, { agentValue: { claudePath: '', enabled: false } });
  assert.equal((await agent.runAgent(off.deps)).off, true);
  const all = rig(t, { values: { autoStartAll: false } });
  assert.equal((await agent.runAgent(all.deps)).off, true);
  assert.equal(off.sends.length + all.sends.length, 0);
  assert.equal(off.list().length + all.list().length, 0);
});

test('without an account list in the shared file it uses the default login', async (t) => {
  const r = rig(t, { accounts: [] });
  assert.deepEqual(agent.readConfig(r.state).accounts, [{ label: 'Claude', configDir: '' }]);
  const none = shared.values(path.join(r.dir, 'none.json'));
  assert.equal(agent.readConfig(none).autoStartAll, true);
  assert.equal(agent.readConfig(none).enabled, true);
});

test('it waits only for a window due within the next few minutes', async (t) => {
  const soon = rig(t, { plan: { session: { percent: 3, resetsAt: iso(T0 + 3 * MIN) }, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } } });
  await agent.runAgent(soon.deps);
  assert.equal(soon.sends.length, 1, 'due in 3 minutes: waited and sent');
  assert.ok(soon.clock.t >= T0 + 3 * MIN + autostart.FIRE_DELAY_MS);
  const far = rig(t, { plan: { session: { percent: 3, resetsAt: iso(T0 + 30 * MIN) }, weekly: { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) } } });
  await agent.runAgent(far.deps);
  assert.equal(far.sends.length, 0);
  assert.equal(far.clock.t, T0, 'due in 30 minutes: left to a later run');
});

test('only one run at a time, and a lock left by a crash is taken over', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const release = agent.acquireLock(dir);
  assert.equal(typeof release, 'function');
  assert.equal(agent.acquireLock(dir), null);
  release();
  const again = agent.acquireLock(dir);
  assert.equal(typeof again, 'function');
  again();
  const stale = Date.now() - agent.LOCK_STALE_MS - 60e3;
  fs.writeFileSync(path.join(dir, 'agent.lock'), '1');
  fs.utimesSync(path.join(dir, 'agent.lock'), stale / 1000, stale / 1000);
  assert.equal(typeof agent.acquireLock(dir), 'function');
});

test('the log stays small: over the limit it keeps the newer half', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-log-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'agent.log');
  const line = `${'x'.repeat(98)}`;
  for (let i = 0; i < 2500; i += 1) agent.appendLog(file, `${String(i).padStart(5, '0')} ${line}`);
  const size = fs.statSync(file).size;
  assert.ok(size <= agent.LOG_MAX_BYTES, `size ${size}`);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines[lines.length - 1].slice(0, 5), '02499', 'the newest line is kept');
  assert.ok(lines.every((l) => l.length === 104), 'no line is cut in half');
});

test('the Claude command is the first one that exists, else the newest one inside an editor extension', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, 'claude.exe');
  fs.writeFileSync(real, '');
  const win = { home: dir, platform: 'win32', pathEnv: '' };
  assert.equal(agent.resolveClaude([path.join(dir, 'gone.exe'), real], win), real);
  // No usable candidate, and none of the editors has it: the bare command.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-home-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  assert.equal(agent.resolveClaude(['', ''], { ...win, home: empty }), 'claude');
  // The newest by version (10 is above 5, not below), whichever editor holds it.
  const exe = (editor, name) => {
    const f = path.join(empty, editor, 'extensions', name, 'resources', 'native-binary', 'claude.exe');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, '');
    return f;
  };
  exe('.vscode', 'anthropic.claude-code-2.0.5-win32-x64');
  const newest = exe('.kiro', 'anthropic.claude-code-2.1.10-win32-x64');
  exe('.cursor', 'anthropic.claude-code-2.1.9-win32-x64');
  assert.equal(agent.resolveClaude(['C:\\gone\\claude.exe'], { ...win, home: empty }), newest);
});

test('on Windows a file without an extension is never taken for Claude', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-ext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'claude'), '#!/bin/sh');
  const win = { home: dir, platform: 'win32', pathEnv: dir };
  assert.equal(agent.resolveClaude([path.join(dir, 'claude'), 'claude'], win), 'claude', 'neither the full path nor the PATH search accepts it');
  fs.writeFileSync(path.join(dir, 'claude.exe'), '');
  assert.equal(agent.resolveClaude(['claude'], win), path.join(dir, 'claude.exe'));
  assert.equal(agent.resolveClaude([path.join(dir, 'claude')], { ...win, platform: 'linux' }), path.join(dir, 'claude'), 'elsewhere it is the program');
});

test('arguments of the command line', () => {
  assert.deepEqual(agent.parseArgs(['--data', 'D:\\x y', '--dry-run', '--claude', 'c.exe', '--no-fetch']), { data: 'D:\\x y', claude: 'c.exe', dryRun: true, noFetch: true });
});

// ---------- what a review of the first version found ----------

const DIR2 = 'C:\\accounts\\b';
const KEY2 = lib.normalizeDir(DIR2);
const week = { percent: 5, resetsAt: iso(T0 + 3 * 24 * H) };

test('a live check that finds a running window is kept: the next window is queued at its end and nothing asks again', async (t) => {
  const end = T0 + 5 * H;
  const r = rig(t, { plan: { fetchedAt: T0 - 6 * H, session: { percent: 50, resetsAt: iso(T0 - H) }, weekly: week } });
  r.fetchPlan = { fetchedAt: T0, session: { percent: 3, resetsAt: iso(end) }, weekly: week };
  for (let i = 0; i < 24; i += 1) {
    await agent.runAgent(r.deps);
    r.clock.t = T0 + (i + 1) * 5 * MIN;
  }
  assert.equal(r.fetched, 1, 'asked once in two hours');
  assert.equal(r.sends.length, 0);
  assert.equal(r.list().length, 1);
  assert.equal(r.list()[0].start, end);
  assert.equal(r.state.get('agentPlans')[KEY].session.resetsAt, iso(end));
});

test('a plan checked a few minutes ago is trusted: no live check before sending', async (t) => {
  const r = rig(t, { plan: { fetchedAt: T0 - 2 * MIN, session: null, weekly: week } });
  let before = -1;
  const exec = r.deps.exec;
  r.deps.exec = async (...x) => {
    before = r.fetched;
    return exec(...x);
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(before, 0, 'nothing was asked before sending');
  assert.equal(r.sends.length, 1);
});

test('after a send, one more check moves the next window to the real end Claude reports', async (t) => {
  const r = rig(t);
  const real = T0 + 4 * H + 23 * MIN; // the window began on a mark before the message, so it ends before message + 5 h
  const exec = r.deps.exec;
  r.deps.exec = async (...a) => {
    const res = await exec(...a);
    r.fetchPlan = { fetchedAt: 1, session: { percent: 1, resetsAt: iso(real) }, weekly: week };
    return res;
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.sends.length, 1);
  assert.equal(r.fetched, 2, 'once before sending, once to confirm');
  assert.equal(r.list().find((x) => x.auto).start, real);
  assert.ok(r.clock.t >= T0 + 20e3, 'it gave Claude a moment');
  assert.equal(r.state.get('agentPlans')[KEY].fetchedAt, r.clock.t, 'kept with the time it was read');
});

test('the confirming check is not made when the login is about to expire', async (t) => {
  const r = rig(t);
  let after = false;
  r.deps.login = () => (after ? { expiresAt: T0, hasTokens: true } : { expiresAt: T0 + 24 * H, hasTokens: true });
  const exec = r.deps.exec;
  r.deps.exec = async (...a) => {
    after = true;
    return exec(...a);
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.sends.length, 1);
  assert.equal(r.fetched, 1, 'only the one before sending');
});

test('the login is looked at again right before every live check', async (t) => {
  const r = rig(t);
  let calls = 0;
  r.deps.login = () => (++calls === 1 ? { expiresAt: T0 + 24 * H, hasTokens: true } : { expiresAt: T0 + MIN, hasTokens: true });
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(r.fetched, 0);
  assert.equal(r.sends.length, 1, 'the message itself still goes out');
});

test('a message that never reached Claude is tried again after 10 minutes, one Claude refused after 3 hours', async (t) => {
  const net = rig(t);
  let fail = true;
  net.deps.exec = async () => {
    net.sends.push(net.clock.t);
    return fail ? { error: new Error('getaddrinfo ENOTFOUND api.anthropic.com'), stdout: '' } : { error: null, stdout: '{"is_error":false}' };
  };
  net.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runAgent(net.deps);
  assert.deepEqual(net.tried()[KEY], { at: T0, ok: false, transient: true });
  fail = false;
  net.clock.t = T0 + 9 * MIN;
  await agent.runAgent(net.deps);
  assert.equal(net.sends.length, 1, 'not yet');
  net.clock.t = T0 + 11 * MIN;
  await agent.runAgent(net.deps);
  assert.equal(net.sends.length, 2, 'tried again');

  const refused = rig(t, { execResult: { error: null, stdout: '{"is_error":true,"result":"limit reached"}' } });
  refused.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runAgent(refused.deps);
  assert.deepEqual(refused.tried()[KEY], { at: T0, ok: false });
  refused.clock.t = T0 + 30 * MIN;
  await agent.runAgent(refused.deps);
  assert.equal(refused.sends.length, 1);
  refused.clock.t = T0 + 3 * H + MIN;
  await agent.runAgent(refused.deps);
  assert.equal(refused.sends.length, 2);
});

test('a message being sent counts as in flight for 3 minutes, and as never sent after that', async (t) => {
  const young = rig(t);
  young.state.set('autoStartTried', () => ({ [KEY]: { at: T0 - MIN, ok: null, pending: true } }));
  young.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runOnce(young.deps);
  assert.equal(young.sends.length, 0);
  assert.match(out.skipped[0].reason, /being sent/);
  const old = rig(t);
  old.state.set('autoStartTried', () => ({ [KEY]: { at: T0 - 10 * MIN, ok: null, pending: true } }));
  old.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(old.deps);
  assert.equal(old.sends.length, 1);
});

test('the pending mark is written before the message goes out', async (t) => {
  const r = rig(t);
  let seen;
  const exec = r.deps.exec;
  r.deps.exec = async (...a) => {
    seen = r.tried()[KEY];
    return exec(...a);
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.deepEqual(seen, { at: T0, ok: null, pending: true });
  assert.equal(r.tried()[KEY].ok, true);
  assert.equal(r.tried()[KEY].pending, undefined);
});

test('no time left in the run: the rest wait for the next one, and stay queued', async (t) => {
  const none = rig(t);
  none.deps.deadline = T0 + MIN;
  none.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(none.deps);
  assert.equal(none.sends.length, 0);
  assert.ok(none.list().some((x) => x.start === T0 - 2 * MIN), 'still queued');

  const two = rig(t, { accounts: [{ label: 'Acc A', configDir: DIR }, { label: 'Acc B', configDir: DIR2 }] });
  two.deps.deadline = T0 + 4 * MIN;
  const exec = two.deps.exec;
  two.deps.exec = async (...a) => {
    two.clock.t += 3 * MIN; // a slow message
    return exec(...a);
  };
  two.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }, { key: KEY2, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(two.deps);
  assert.equal(two.sends.length, 1);
  assert.ok(two.list().some((x) => x.key === KEY2 && x.start === T0 - 2 * MIN));
});

test('the wait for an account is never longer than the time left', async (t) => {
  const r = rig(t);
  let limit;
  r.deps.exclusive = (c, o, job, opts) => {
    limit = opts.maxWaitMs;
    return job({ child() {} });
  };
  r.deps.deadline = T0 + 2 * MIN + 30e3;
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }]);
  await agent.runOnce(r.deps);
  assert.equal(limit, 2 * MIN + 30e3);
});

test('one account failing, even its failure note, does not stop the others', async (t) => {
  const r = rig(t, { accounts: [{ label: 'Acc A', configDir: DIR }, { label: 'Acc B', configDir: DIR2 }] });
  r.deps.exec = async (cp, args, env) => {
    r.sends.push(env[lib.ENV_KEY]);
    return env[lib.ENV_KEY] === DIR ? { error: new Error('boom'), stdout: '' } : { error: null, stdout: '{"is_error":false}' };
  };
  const real = r.state;
  r.deps.state = {
    get: (k) => real.get(k),
    set: (k, change) => {
      if (k === 'autoStartTried' && JSON.stringify(change({})).includes('"ok":false')) throw new Error('state.json is busy');
      return real.set(k, change);
    },
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }, { key: KEY2, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runOnce(r.deps);
  assert.deepEqual(r.sends.sort(), [DIR, DIR2].sort());
  assert.equal(out.sent.length, 1);
  assert.ok(r.said.some((m) => /failure not noted/.test(m)));
});

test('an exception inside one account is caught and the next account still sends', async (t) => {
  const r = rig(t, { accounts: [{ label: 'Acc A', configDir: DIR }, { label: 'Acc B', configDir: DIR2 }] });
  const claim = autostart.claim;
  r.deps.claim = (dir, item, now) => {
    if (item.key === KEY) throw new Error('claim exploded');
    return claim(dir, item, now);
  };
  r.state.set('autoStarts', () => [{ key: KEY, start: T0 - 2 * MIN, auto: true }, { key: KEY2, start: T0 - 2 * MIN, auto: true }]);
  const out = await agent.runOnce(r.deps);
  assert.equal(out.sent.length, 1);
  assert.equal(r.sends[0].env[lib.ENV_KEY], DIR2);
});

test('it only waits for windows of accounts that can send here', async (t) => {
  const r = rig(t, {
    accounts: [{ label: 'Acc A', configDir: DIR }, { label: 'Acc B', configDir: DIR2 }],
    plan: { fetchedAt: T0, session: { percent: 1, resetsAt: iso(T0 + 3 * H) }, weekly: week },
  });
  r.deps.login = (dir) => (dir === DIR2 ? { expiresAt: 0, hasTokens: false } : { expiresAt: T0 + 24 * H, hasTokens: true });
  r.state.set('autoStarts', () => [{ key: KEY2, start: T0 + 2 * MIN, auto: true }]);
  const out = await agent.runAgent(r.deps);
  assert.equal(out.next.key, KEY);
  assert.equal(r.clock.t, T0, 'the signed-out account\'s entry did not make it wait');
});

test('the dry run ends with one summary line per account', async (t) => {
  const r = rig(t, { dryRun: true, accounts: [{ label: 'Acc A', configDir: DIR }, { label: 'Acc B', configDir: DIR2 }, { label: 'Acc C', configDir: 'C:\\accounts\\c' }] });
  r.deps.readPlan = async (dir) => (dir === DIR ? { fetchedAt: T0, session: { percent: 2, resetsAt: iso(T0 + 2 * H) }, weekly: week } : null);
  r.deps.login = (dir) => (dir === 'C:\\accounts\\c' ? { expiresAt: 0, hasTokens: false } : { expiresAt: T0 + 24 * H, hasTokens: true });
  await agent.runAgent(r.deps);
  const lines = r.said.filter((m) => m.startsWith('summary '));
  assert.equal(lines.length, 3, lines.join('\n'));
  assert.match(lines.find((l) => l.includes('Acc A')), /next queued .*; a window runs until .*; would not send now: a session window is already running/);
  assert.match(lines.find((l) => l.includes('Acc B')), /would send now/);
  assert.match(lines.find((l) => l.includes('Acc C')), /not handled, login is empty/);
});

test('a login that needs renewing is not renewed by an auto-start right after a wake or offline: tried again in 10 minutes', async (t) => {
  for (const wait of ['waking', 'offline']) {
    const r = rig(t);
    r.deps.login = () => ({ expiresAt: T0 - 2 * H, hasTokens: true }); // idle for hours: the message would renew it
    let asked = 0;
    r.deps.renewalBlock = async () => {
      asked += 1;
      return wait;
    };
    const out = await agent.runAgent(r.deps);
    assert.equal(r.sends.length, 0, `${wait}: Claude was not started`);
    assert.ok(asked >= 1);
    assert.equal(out.sent.length, 0);
    assert.equal(r.tried()[KEY].ok, false);
    assert.equal(r.tried()[KEY].transient, true, `${wait}: a passing reason, so it is tried again soon`);
    assert.ok(r.said.some((m) => /its login needs renewing/.test(m)), r.said.join('\n'));
  }
});

test('a login that needs renewing is sent once the network is settled; a fresh login never asks', async (t) => {
  const r = rig(t);
  r.deps.login = () => ({ expiresAt: T0 - 2 * H, hasTokens: true });
  r.deps.renewalBlock = async () => '';
  await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 1);
  const fresh = rig(t);
  fresh.deps.renewalBlock = async () => assert.fail('a fresh login needs no renewal check');
  await agent.runAgent(fresh.deps);
  assert.equal(fresh.sends.length, 1);
});

test('a message that may renew the login is sent patiently (never killed); a fresh login is sent as before', async (t) => {
  const seen = [];
  for (const login of [{ expiresAt: T0 - 2 * H, hasTokens: true }, { expiresAt: T0 + 7 * MIN, hasTokens: true }, { expiresAt: T0 + 24 * H, hasTokens: true }]) {
    const r = rig(t);
    r.deps.login = () => login;
    r.deps.renewalBlock = async () => '';
    r.deps.exec = async (claudePath, args, env, child, opts = {}) => {
      seen.push(Boolean(opts.patient));
      assert.equal(typeof opts.hold, 'function', 'the lock can be kept until Claude has ended');
      return { error: null, stdout: '{"type":"result","is_error":false,"result":"ok"}' };
    };
    await agent.runAgent(r.deps);
  }
  assert.deepEqual(seen, [true, true, false], 'idle, within 10 minutes of running out, fresh');
});

test('a login that comes close to running out while the run waits for its lock is held back too', async (t) => {
  const r = rig(t);
  let locked = false;
  r.deps.login = () => (locked ? { expiresAt: T0 + 3 * MIN, hasTokens: true } : { expiresAt: T0 + 24 * H, hasTokens: true });
  const job = r.deps.exclusive;
  r.deps.exclusive = (dir, owner, fn, opts) => {
    locked = true;
    return job(dir, owner, fn, opts);
  };
  r.deps.renewalBlock = async () => 'waking';
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0, 'Claude was not started');
  assert.equal(out.sent.length, 0);
  assert.equal(r.tried()[KEY].transient, true, 'tried again in 10 minutes');
});

test('the runner sees a wake: a beat older than 7 minutes, or a wait that ended a minute late; the beat is written again at the end', async (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-agent-beat-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const was = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'https://proxy.invalid:1'; // the network check then answers "unknown, allowed" without the network
  t.after(() => (was === undefined ? delete process.env.HTTPS_PROXY : (process.env.HTTPS_PROXY = was)));
  const beat = path.join(data, 'agent-beat');
  fs.writeFileSync(beat, String(Date.now() - 8 * MIN));
  assert.equal(await agent.realDeps({ data, claude: '', dryRun: false }).renewalBlock(), 'waking', 'one run missed: the PC slept');
  fs.writeFileSync(beat, String(Date.now() - 4 * MIN));
  const d = agent.realDeps({ data, claude: '', dryRun: false });
  assert.equal(await d.renewalBlock(), '', 'the last run was 4 minutes ago: awake');
  const realNow = Date.now;
  t.after(() => (Date.now = realNow));
  const slept = d.sleep(20);
  Date.now = () => realNow() + 2 * MIN; // the PC slept during the wait
  await slept;
  Date.now = realNow;
  assert.equal(await d.renewalBlock(), 'waking', 'a wait that ended late');
  fs.rmSync(beat);
  await d.finish(1000);
  assert.ok(fs.existsSync(beat), 'beat again at the end of the run');
});

test('a renewal started earlier for the account and still running is not joined by a second one: tried again in 10 minutes', async (t) => {
  const r = rig(t);
  r.deps.login = () => ({ expiresAt: T0 - 2 * H, hasTokens: true });
  r.deps.renewalBlock = async () => '';
  const asked = [];
  r.deps.patientBusy = (dir) => asked.push(dir) > 0;
  const out = await agent.runAgent(r.deps);
  assert.equal(r.sends.length, 0, 'Claude was not started');
  assert.equal(out.sent.length, 0);
  assert.deepEqual([...new Set(asked)], [DIR]);
  assert.equal(r.tried()[KEY].transient, true);
  assert.ok(r.said.some((m) => /still running/.test(m)), r.said.join('\n'));
  const fresh = rig(t);
  fresh.deps.patientBusy = () => assert.fail('a fresh login starts no patient run');
  await agent.runAgent(fresh.deps);
  assert.equal(fresh.sends.length, 1);
});

test('a session begun by the user, with only old usage kept: it is asked once, and nothing is queued again and again', async (t) => {
  const old = { session: { percent: 7, resetsAt: iso(T0 - MIN) }, weekly: week, fetchedAt: T0 - 5 * H };
  const r = rig(t, { plan: old });
  r.fetchPlan = { session: { percent: 1, resetsAt: iso(T0 + 4 * H) }, weekly: week };
  const queued = [];
  for (let i = 0; i < 6; i += 1) {
    queued.push(...(await agent.runOnce(r.deps)).added);
    r.state.set('autoStarts', (cur) => (cur || []).filter((x) => x.start > r.clock.t + MIN)); // an editor drops a "start now"
    r.clock.t += 5 * MIN;
  }
  assert.deepEqual(queued.map((x) => x.start), [T0 + 4 * H], 'one entry, at the end of the running session');
  assert.equal(r.fetched, 1);
  assert.equal(r.sends.length, 0);
});

test('a login that may not be asked: the usage an editor shares stops the queueing too', async (t) => {
  const r = rig(t, { plan: { session: { percent: 7, resetsAt: iso(T0 - MIN) }, weekly: week, fetchedAt: T0 - 5 * H } });
  r.deps.login = () => ({ expiresAt: T0 - MIN, hasTokens: true });
  const known = { session: { percent: 1, resetsAt: iso(T0 + 4 * H) }, weekly: week, fetchedAt: T0 - 2 * MIN, other: 'x' };
  r.state.set('agentPlans', (cur) => autostart.sharePlan(cur, KEY, known));
  const out = await agent.runOnce(r.deps);
  assert.deepEqual(out.added.map((x) => x.start), [T0 + 4 * H]);
  assert.equal(r.fetched, 0);
  const before = r.state.get('agentPlans');
  for (const plan of [{ ...known, session: null, fetchedAt: T0 - 3 * MIN }, null, {}]) r.state.set('agentPlans', (cur) => autostart.sharePlan(cur, KEY, plan));
  assert.deepEqual(r.state.get('agentPlans'), before, 'older or no usage changes nothing, and loses nothing');
  assert.equal('other' in r.state.get('agentPlans')[KEY], false, 'only what is needed is kept');
});

test('no usage is asked for an account that would not be queued: used-up week, a refused message, an unticked window', async (t) => {
  const old = { session: null, weekly: week, fetchedAt: T0 - 5 * H };
  for (const [plan, key, value] of [[{ ...old, weekly: { ...week, percent: 100 } }], [old, 'autoStartTried', { [KEY]: { at: T0 - H, ok: false } }], [old, 'autoStartsDeclined', [{ key: KEY, start: T0 - MIN }]]]) {
    const r = rig(t, { plan });
    if (key) r.state.set(key, () => value);
    await agent.runOnce(r.deps);
    assert.equal(r.fetched, 0);
  }
});
