// What happened on 2 and 3 Dec: the automatic usage check started Claude for an account idle for hours. Its access
// token had run out, Claude tried to renew it, the server refused, and Claude emptied the login (signed out).
// Automatic checks now skip a login whose token has run out; these tests cover how that is decided.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

const SECRET_A = 'sk-ant-oat01-SECRET-ACCESS';
const SECRET_R = 'sk-ant-ort01-SECRET-REFRESH';

function loginFolder(credentials) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'login-state-'));
  if (credentials !== undefined) fs.writeFileSync(path.join(dir, '.credentials.json'), typeof credentials === 'string' ? credentials : JSON.stringify(credentials));
  return dir;
}
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });
const oauth = (o) => ({ claudeAiOauth: { scopes: ['user:inference'], subscriptionType: 'max', ...o } });

test('loginState returns only the expiry and whether tokens are present, never the tokens', () => {
  const dir = loginFolder(oauth({ accessToken: SECRET_A, refreshToken: SECRET_R, expiresAt: 1764750000000 }));
  try {
    const s = lib.loginState(dir);
    assert.deepEqual(s, { expiresAt: 1764750000000, hasTokens: true });
    assert.ok(!JSON.stringify(s).includes('SECRET'), 'no token leaves loginState');
  } finally {
    rm(dir);
  }
});

test('loginState sees a login Claude emptied after a refused renewal', () => {
  const dir = loginFolder(oauth({ accessToken: '', refreshToken: '', expiresAt: 0 }));
  try {
    assert.deepEqual(lib.loginState(dir), { expiresAt: 0, hasTokens: false });
  } finally {
    rm(dir);
  }
});

test('loginState needs both tokens', () => {
  const dir = loginFolder(oauth({ accessToken: SECRET_A, expiresAt: 5 }));
  try {
    assert.equal(lib.loginState(dir).hasTokens, false);
  } finally {
    rm(dir);
  }
});

test('loginState: no file is unknown; a file that is not JSON (mid-write) is unreadable', () => {
  const none = loginFolder();
  const bad = loginFolder('{"claudeAiOauth":{"accessT');
  try {
    assert.equal(lib.loginState(none), null);
    assert.deepEqual(lib.loginState(bad), { unreadable: true });
    assert.equal(lib.loginState(path.join(os.tmpdir(), 'no-such-login-xyz')), null);
  } finally {
    rm(none);
    rm(bad);
  }
});

test('loginState with no claudeAiOauth block is unknown, not signed out (it may hold only MCP logins)', () => {
  for (const c of [{}, { mcpOAuth: { server: { accessToken: SECRET_A } } }, { claudeAiOauth: 'x' }]) {
    const dir = loginFolder(c);
    try {
      assert.equal(lib.loginState(dir), null, JSON.stringify(c).slice(0, 20));
      assert.equal(lib.autoCheckBlock(lib.loginState(dir)), '');
    } finally {
      rm(dir);
    }
  }
});

test('autoCheckBlock: a file being rewritten skips this turn only', () => {
  assert.equal(lib.autoCheckBlock({ unreadable: true }), 'busy');
});

test('statusFromFiles: a login Claude emptied reads as signed out; other files as before', () => {
  const make = (cred) => {
    const dir = loginFolder(cred);
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'r@example.com' } }));
    return dir;
  };
  const emptied = make(oauth({ accessToken: '', refreshToken: '', expiresAt: 0 }));
  const good = make(oauth({ accessToken: SECRET_A, refreshToken: SECRET_R, expiresAt: 1 }));
  const other = make({});
  try {
    assert.equal(lib.statusFromFiles(emptied).loggedIn, false);
    assert.equal(lib.statusFromFiles(good).loggedIn, true);
    assert.ok(!JSON.stringify(lib.statusFromFiles(good)).includes('SECRET'));
    assert.equal(lib.statusFromFiles(other).loggedIn, true);
  } finally {
    rm(emptied);
    rm(good);
    rm(other);
  }
});

test('autoCheckBlock: a fresh token may be checked', () => {
  const now = Date.UTC(2026, 11, 3, 13, 15);
  assert.equal(lib.autoCheckBlock({ expiresAt: now + 3 * 3600 * 1000, hasTokens: true }, now), '');
});

test('autoCheckBlock: a token that has run out is not checked automatically (the Riya case)', () => {
  const now = Date.UTC(2026, 11, 3, 13, 18);
  const ranOut = Date.UTC(2026, 11, 3, 7, 23); // last used 23:23, token lasts 8 hours
  assert.equal(lib.autoCheckBlock({ expiresAt: ranOut, hasTokens: true }, now), 'expired');
});

test('autoCheckBlock: a token about to run out counts as run out, since Claude would renew it on start', () => {
  const now = 1_000_000_000_000;
  assert.equal(lib.autoCheckBlock({ expiresAt: now + lib.RENEW_MARGIN_MS - 1, hasTokens: true }, now), 'expired');
  assert.equal(lib.autoCheckBlock({ expiresAt: now + lib.RENEW_MARGIN_MS, hasTokens: true }, now), 'expired');
  assert.equal(lib.autoCheckBlock({ expiresAt: now + lib.RENEW_MARGIN_MS + 1, hasTokens: true }, now), '');
});

test('autoCheckBlock: an emptied login is not checked', () => {
  assert.equal(lib.autoCheckBlock({ expiresAt: 0, hasTokens: false }), 'empty');
});

test('autoCheckBlock: unknown state does not block (behaves as before)', () => {
  assert.equal(lib.autoCheckBlock(null), '');
  assert.equal(lib.autoCheckBlock({ expiresAt: 0, hasTokens: true }), '', 'no expiry recorded');
});

// What happened on 22 Dec (Sam) and before: background work started Claude for a login that needed renewing. These
// cover what every background start now checks first, and the login's fixed end date.
test('loginState reports the fixed end and why Claude emptied a login, never the tokens', () => {
  const now = Date.now();
  const dir = loginFolder(oauth({ accessToken: SECRET_A, refreshToken: SECRET_R, expiresAt: now + 3600e3, refreshTokenExpiresAt: now + 3 * 86400e3 }));
  const ended = loginFolder(oauth({ accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: now - 1000, loginEnded: 'time_limit' }));
  try {
    const s = lib.loginState(dir);
    assert.equal(s.endsAt, now + 3 * 86400e3);
    assert.equal(s.ended, undefined);
    assert.ok(!JSON.stringify(s).includes('SECRET'), 'no token leaves loginState');
    assert.deepEqual(lib.loginState(ended), { expiresAt: 0, hasTokens: false, endsAt: now - 1000, ended: 'time_limit' });
  } finally {
    rm(dir);
    rm(ended);
  }
});

test('loginEndsSoon: whole days left within 5 days, else null', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const s = (endsAt, hasTokens = true) => ({ expiresAt: now + 3600e3, hasTokens, endsAt });
  assert.equal(lib.loginEndsSoon(s(now + 3.3 * 86400e3), now), 4, 'Vishal: 3.3 days left reads 4 days');
  assert.equal(lib.loginEndsSoon(s(now + 2 * 3600e3), now), 1);
  assert.equal(lib.loginEndsSoon(s(now - 1000), now), null, 'past its end: it has ended, not ending soon (see loginEnded)');
  assert.equal(lib.loginEnded(s(now - 1000), now), true);
  assert.equal(lib.loginEnded(s(now + 1000), now), false);
  assert.equal(lib.loginEnded({ hasTokens: false, ended: 'time_limit' }, now), true, 'Claude marked it');
  assert.equal(lib.loginEndsSoon(s(now + 6 * 86400e3), now), null, 'not yet');
  assert.equal(lib.loginEndsSoon(s(now + 86400e3, false), now), null, 'already signed out');
  assert.equal(lib.loginEndsSoon({ expiresAt: now, hasTokens: true }, now), null, 'no end recorded');
  assert.equal(lib.loginEndsSoon(null, now), null);
});

test('beat: a gap longer than the heartbeat means the PC woke; the wake is kept until the next one', () => {
  const t = Date.UTC(2026, 11, 22, 12);
  let w = lib.beat(null, t);
  assert.deepEqual(w, { beatAt: t, wokeAt: 0 }, 'a first beat is no wake');
  w = lib.beat(w, t + 60e3);
  assert.equal(w.wokeAt, 0, 'one minute later: awake all along');
  w = lib.beat(w, t + 60e3 + 8 * 3600e3);
  assert.equal(w.wokeAt, t + 60e3 + 8 * 3600e3, 'eight hours later: it slept');
  w = lib.beat(w, t + 2 * 60e3 + 8 * 3600e3);
  assert.equal(w.wokeAt, t + 60e3 + 8 * 3600e3, 'the wake time stays');
  assert.equal(lib.beat({ beatAt: t }, t + 12 * 60e3, 11 * 60e3).wokeAt, t + 12 * 60e3, 'the agent uses its own gap');
});

test('renewalBlock: a login that needs renewing waits after a wake and without a network', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  assert.equal(lib.renewalBlock({ now, wokeAt: now - 60e3, online: true }), 'waking');
  assert.equal(lib.renewalBlock({ now, wokeAt: now - lib.WAKE_SETTLE_MS - 1, online: false }), 'offline');
  assert.equal(lib.renewalBlock({ now, wokeAt: now - lib.WAKE_SETTLE_MS - 1, online: true }), '');
  assert.equal(lib.renewalBlock({ now, wokeAt: 0, online: true }), '', 'no wake seen');
});

test('work nobody asked for keeps 10 minutes away from a renewal; a click keeps Claude\'s own 5', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  const s = { expiresAt: now + 7 * 60e3, hasTokens: true };
  assert.equal(lib.autoCheckBlock(s, now), '', 'a click may check it');
  assert.equal(lib.autoCheckBlock(s, now, lib.BACKGROUND_MARGIN_MS), 'expired', 'a background check leaves it alone');
  assert.equal(lib.autoCheckBlock({ ...s, expiresAt: now + 11 * 60e3 }, now, lib.BACKGROUND_MARGIN_MS), '');
});

test('readStatus looks at the login again right before Claude starts: within the margin it answers from the files', async (t) => {
  const dir = loginFolder(oauth({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 7 * 60e3 }));
  t.after(() => rm(dir));
  fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'x@example.com' } }));
  const missing = path.join(dir, 'no-such-claude.exe'); // starting it would fail with ENOENT
  const r = await lib.readStatus(dir, missing);
  assert.equal(r.blocked, 'expired');
  assert.equal(r.loggedIn, true);
  assert.equal(r.email, 'x@example.com');
  assert.equal(r.error, undefined, 'Claude was not started');
  const asked = await lib.readStatus(dir, missing, 60000, () => {}, 60e3);
  assert.equal(asked.blocked, undefined, 'with a smaller margin Claude is started (and here not found)');
});

test('a patient run is never killed: after the wait the caller moves on and Claude ends by itself', async (t) => {
  const dir = loginFolder();
  t.after(() => rm(dir));
  const file = path.join(dir, 'done');
  const code = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(file)}, 'done'), 1200)`;
  const answer = await new Promise((resolve) => {
    const p = lib.runClaude(process.execPath, ['-e', code], { patient: true, waitMs: 200 }, (err) => resolve({ err, p }));
  });
  assert.equal(answer.err.patient, true);
  assert.ok(!fs.existsSync(file), 'the caller stopped waiting before Claude finished');
  await answer.p.exited;
  assert.equal(fs.readFileSync(file, 'utf8'), 'done', 'it was left to finish');
  const quick = path.join(dir, 'quick');
  const killed = await new Promise((resolve) => {
    const p = lib.runClaude(process.execPath, ['-e', code.replace(JSON.stringify(file), JSON.stringify(quick))], { timeoutMs: 200 }, (err) => p.exited.then(() => resolve(err)));
  });
  assert.ok(killed && killed.killed, 'not patient: stopped at the time limit, as before');
  await new Promise((r) => setTimeout(r, 1300));
  assert.ok(!fs.existsSync(quick));
});

test('the network check goes through the proxy Claude would use', async (t) => {
  const http = require('http');
  let status = 200;
  const proxy = http.createServer((q, s) => s.end());
  proxy.on('connect', (req, socket) => {
    socket.end(`HTTP/1.1 ${status} X\r\n\r\n`);
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  t.after(() => proxy.close());
  const env = { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}` };
  assert.equal(await lib.probeOnline('https://platform.claude.com/', 3000, env), true);
  status = 502;
  assert.equal(await lib.probeOnline('https://platform.claude.com/', 3000, env), false, 'the proxy could not reach the server');
  status = 407;
  assert.equal(await lib.probeOnline('https://platform.claude.com/', 3000, env), true, 'a proxy asking for a password answered: not offline');
  assert.equal(await lib.probeOnline('https://platform.claude.com/', 3000, { HTTPS_PROXY: 'https://proxy.invalid:1' }), true, 'a proxy it cannot ask counts as unknown, so it does not block');
  assert.equal(lib.proxyFor('https://platform.claude.com/', { HTTPS_PROXY: 'p:1', NO_PROXY: 'localhost,.claude.com' }), null, 'NO_PROXY is honored');
  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  assert.equal(await lib.probeOnline('https://platform.claude.com/', 3000, { HTTP_PROXY: `127.0.0.1:${port}` }), false, 'a proxy that is not there');
});

test('a chat process being ended gets its input closed first, and is stopped only if it is still there after the grace', async () => {
  const { EventEmitter } = require('events');
  const { PassThrough } = require('stream');
  const fake = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), exitCode: null, signalCode: null, kills: 0, kill() { this.kills += 1; } });
  const stuck = fake();
  lib.endGently(stuck, 100);
  assert.equal(stuck.stdin.writableEnded, true, 'input ended at once');
  assert.equal(stuck.kills, 0, 'not stopped at once: it may be renewing the login');
  const done = fake();
  lib.endGently(done, 100);
  done.exitCode = 0;
  done.emit('exit', 0);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stuck.kills, 1, 'still running after the grace: stopped');
  assert.equal(done.kills, 0, 'it ended by itself: never stopped');
  assert.equal(lib.END_GRACE_MS, 15000);
});

test('a patient run keeps its pid in a file while it runs, so a second one waits; a stuck one is stopped at the ceiling', async (t) => {
  const dir = loginFolder();
  t.after(() => rm(dir));
  const file = lib.patientFile(dir, 'C:\\accounts\\a');
  assert.equal(file, lib.patientFile(dir, 'c:/accounts/a/'), 'one file per account, however the folder is written');
  assert.equal(lib.patientRunning(file), false, 'nothing recorded');
  const stuck = 'setTimeout(() => {}, 20000)';
  const t0 = Date.now();
  const p = lib.runClaude(process.execPath, ['-e', stuck], { patient: true, waitMs: 100, ceilingMs: 600, pidFile: file }, () => {});
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(lib.patientRunning(file), true, 'recorded while it runs');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, p.pid);
  await p.exited;
  assert.ok(Date.now() - t0 < 5000, 'stopped at the ceiling, not after 20 s');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fs.existsSync(file), false, 'the record goes with it');
  assert.equal(lib.patientRunning(file), false);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() }));
  assert.equal(lib.patientRunning(file), true, 'a live pid on this PC');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now() - lib.PATIENT_CEILING_MS - 2 * 60e3 }));
  assert.equal(lib.patientRunning(file), false, 'older than the ceiling: its pid may belong to something else now');
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: 'another-pc', at: Date.now() }));
  assert.equal(lib.patientRunning(file), false);
  assert.equal(lib.PATIENT_CEILING_MS, 25 * 60e3);
});

test('a check the user asked for keeps 7 minutes away from a renewal', () => {
  const now = Date.UTC(2026, 11, 22, 12);
  assert.equal(lib.MANUAL_MARGIN_MS, 7 * 60e3);
  assert.equal(lib.autoCheckBlock({ expiresAt: now + 6 * 60e3, hasTokens: true }, now, lib.MANUAL_MARGIN_MS), 'expired');
  assert.equal(lib.autoCheckBlock({ expiresAt: now + 8 * 60e3, hasTokens: true }, now, lib.MANUAL_MARGIN_MS), '');
});
