// What happened on 14 Nov: a busy computer made every "claude auth status" slow, the checks timed out, and all six
// accounts showed "Not found" although none was signed out.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

function loginFolder({ email = 'sam@example.com', org = 'Northwind', credentials = true, oauth = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-'));
  if (oauth) fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email, organizationName: org } }));
  if (credentials) fs.writeFileSync(path.join(dir, '.credentials.json'), 'SECRET-DO-NOT-READ');
  return dir;
}
const rm = (d) => fs.rmSync(d, { recursive: true, force: true });

test('details are read from the recorded files without opening the credentials', () => {
  const dir = loginFolder();
  try {
    const s = lib.statusFromFiles(dir);
    assert.equal(s.loggedIn, true);
    assert.equal(s.email, 'sam@example.com');
    assert.equal(s.orgName, 'Northwind');
    assert.ok(!JSON.stringify(s).includes('SECRET'), 'the credentials file is never read');
    assert.equal(lib.statusFromFiles(loginFolder({ credentials: false })).loggedIn, false, 'no credentials file: signed out');
    assert.equal(lib.statusFromFiles(loginFolder({ oauth: false })), null, 'nothing recorded: unknown');
    assert.equal(lib.statusFromFiles(path.join(os.tmpdir(), 'no-such-folder-xyz')), null);
  } finally {
    rm(dir);
  }
});

test('a slow or failing Claude no longer turns a signed-in account into "Not found"', async () => {
  const dir = loginFolder();
  try {
    // node is not claude: it starts, prints nothing useful and fails, like a check that timed out or crashed.
    const s = await lib.readStatus(dir, process.execPath, 5000);
    assert.equal(s.loggedIn, true, 'still signed in');
    assert.equal(s.email, 'sam@example.com');
    assert.equal(s.error, undefined, 'no error is reported');
  } finally {
    rm(dir);
  }
});

test('a timeout falls back the same way', async () => {
  const dir = loginFolder();
  const slow = path.join(dir, 'slow.js');
  fs.writeFileSync(slow, 'setTimeout(() => {}, 30000);');
  try {
    // A command that never answers within the limit (100 ms here, 60 s in the extension).
    const s = await lib.readStatus(dir, process.execPath, 100);
    assert.equal(s.loggedIn, true);
    assert.equal(s.error, undefined);
  } finally {
    rm(dir);
  }
});

test('"not found" still shows when the Claude command itself is missing', async () => {
  const dir = loginFolder();
  try {
    const s = await lib.readStatus(dir, 'definitely-not-a-claude-command-xyz', 5000);
    assert.equal(s.loggedIn, false);
    assert.ok(s.error, 'reported as an error, so the panel says Claude Code was not found');
  } finally {
    rm(dir);
  }
});

test('a folder with nothing recorded and a failing command is still an error, not a guess', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'status-empty-'));
  try {
    const s = await lib.readStatus(dir, process.execPath, 3000);
    assert.equal(s.loggedIn, false);
    assert.ok(s.error);
  } finally {
    rm(dir);
  }
});

test('six checks at once never run more than two at a time, and all of them finish', async () => {
  let running = 0;
  let peak = 0;
  const task = (n) => () =>
    new Promise((resolve) => {
      running += 1;
      peak = Math.max(peak, running);
      setTimeout(() => {
        running -= 1;
        resolve(n);
      }, 40);
    });
  const out = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => lib.limited(task(n))));
  assert.deepEqual(out, [1, 2, 3, 4, 5, 6]);
  assert.equal(peak, 2);
  // A check that fails does not block the ones waiting behind it.
  const after = await Promise.all([lib.limited(() => Promise.reject(new Error('x'))), lib.limited(task('ok')), lib.limited(task('ok2'))]);
  assert.deepEqual(after.slice(1), ['ok', 'ok2']);
});
