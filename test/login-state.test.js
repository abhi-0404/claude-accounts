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
