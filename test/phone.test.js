const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const ph = require('../phone');

// ---------- pure helpers ----------

test('only Tailscale addresses count as Tailscale', () => {
  assert.equal(ph.isTailscaleIp('100.64.0.1'), true);
  assert.equal(ph.isTailscaleIp('100.127.255.254'), true);
  assert.equal(ph.isTailscaleIp('100.63.0.1'), false);
  assert.equal(ph.isTailscaleIp('100.128.0.1'), false);
  assert.equal(ph.isTailscaleIp('192.168.1.5'), false);
  const ifaces = { Wi: [{ family: 'IPv4', address: '192.168.1.5', internal: false }], Tailscale: [{ family: 'IPv4', address: '100.101.1.2', internal: false }, { family: 'IPv6', address: 'fd7a::1', internal: false }] };
  assert.deepEqual(ph.tailscaleAddresses(ifaces), ['100.101.1.2']);
});

test('the Host header must name this PC (no look-alike domains)', () => {
  assert.equal(ph.hostAllowed('localhost:8787'), true);
  assert.equal(ph.hostAllowed('127.0.0.1:8787'), true);
  assert.equal(ph.hostAllowed('100.101.1.2:8787', ['100.101.1.2']), true);
  assert.equal(ph.hostAllowed('laptop:8787'), true, 'Tailscale short name');
  assert.equal(ph.hostAllowed('laptop.tail1234.ts.net:8787'), true);
  assert.equal(ph.hostAllowed('evil.example.com:8787'), false);
  assert.equal(ph.hostAllowed('100.101.1.9:8787', ['100.101.1.2']), false);
  assert.equal(ph.hostAllowed(''), false);
});

test('a pairing code works once, gives a lasting key, and wrong codes run out', () => {
  const now = 1000;
  let s = ph.withCode({}, '123456', now);
  assert.equal(JSON.stringify(s).includes('123456'), false, 'only a hash of the code is saved');
  let r = ph.tryCode(s, '000000', now);
  assert.equal(r.ok, false);
  assert.equal(r.store.code.tries, 1);
  r = ph.tryCode(r.store, '123456', now);
  assert.equal(r.ok, true);
  assert.ok(r.store.key.length >= 40);
  assert.equal(r.store.code, null, 'used up');
  assert.equal(ph.tryCode(r.store, '123456', now).ok, false, 'not twice');

  const key = r.store.key;
  const again = ph.tryCode(ph.withCode(r.store, '654321', now), '654321', now);
  assert.equal(again.store.key, key, 'a second phone gets the same key');

  s = ph.withCode({}, '111111', now);
  for (let i = 0; i < ph.MAX_CODE_TRIES; i += 1) s = ph.tryCode(s, '222222', now).store;
  assert.equal(ph.tryCode(s, '111111', now).ok, false, 'too many wrong tries end the code');
  assert.equal(ph.tryCode(ph.withCode({}, '333333', now), '333333', now + ph.CODE_TTL_MS + 1).ok, false, 'expired');
});

test('secrets compare safely', () => {
  assert.equal(ph.sameSecret('abc', 'abc'), true);
  assert.equal(ph.sameSecret('abc', 'abd'), false);
  assert.equal(ph.sameSecret('', ''), false);
  assert.equal(ph.sameSecret(undefined, 'x'), false);
});

const sessions = [
  { id: 'a', title: 'Fix login', cwd: 'D:\\work\\app', mtimeMs: 300 },
  { id: 'b', title: 'Add tests', cwd: 'd:\\work\\app\\', mtimeMs: 100 },
  { id: 'c', title: 'Notes', cwd: 'D:\\personal\\notes', mtimeMs: 200 },
  { id: 'a', title: 'Fix login', cwd: 'D:\\work\\app', mtimeMs: 300 },
  { id: 'd', title: 'No folder', cwd: '', mtimeMs: 999 },
];

test('projects come from chats, newest first, one per folder', () => {
  const p = ph.projectsFrom(sessions);
  assert.deepEqual(
    p.map((x) => [x.name, x.lastAt]),
    [
      ['app', 300],
      ['notes', 200],
    ]
  );
  assert.deepEqual(
    ph.chatsIn(sessions, 'D:\\work\\app').map((c) => c.id),
    ['a', 'b'],
    'no duplicates, case and trailing slash ignored'
  );
});

test('a project keeps the account you chose; otherwise the one with the most left', () => {
  const cands = [
    { key: 'k1', label: 'One', signedIn: true, weeklyPercent: 90, sessionPercent: 10 },
    { key: 'k2', label: 'Two', signedIn: true, weeklyPercent: 20, sessionPercent: 10 },
    { key: 'k3', label: 'Three', signedIn: false, weeklyPercent: 0, sessionPercent: 0 },
  ];
  assert.equal(ph.pickAccount({ projects: {} }, 'D:\\x', cands), 'k2');
  assert.equal(ph.pickAccount({ projects: { [ph.folderKey('D:\\x')]: 'k1' } }, 'D:\\X', cands), 'k1');
  assert.equal(ph.pickAccount({ projects: { [ph.folderKey('D:\\x')]: 'k3' } }, 'D:\\x', cands), 'k2', 'a signed-out choice is skipped');
  assert.equal(ph.pickAccount({}, 'D:\\x', []), '');
});

test('the page never gets login folders', () => {
  const pub = ph.publicAccounts([{ key: 'k', label: 'L', configDir: 'C:\\secret', signedIn: true, sessionPercent: 12.4, weeklyPercent: NaN }]);
  assert.equal(JSON.stringify(pub).includes('secret'), false);
  assert.equal(pub[0].session, 12);
  assert.equal(pub[0].weekly, null);
});

test('an out-of-limit reply is recognised', () => {
  assert.equal(ph.limitHit({ t: 'done', ok: false, text: "You've hit your usage limit" }), true);
  assert.equal(ph.limitHit({ t: 'done', ok: true, text: '' }), false);
  assert.equal(ph.limitHit({ t: 'done', ok: false, text: 'Network error' }), false);
});

// ---------- the server, end to end, with a fake Claude ----------

function fakeClaude(calls) {
  return (cmd, args, opts) => {
    const proc = new EventEmitter();
    proc.stdin = new PassThrough();
    proc.stdout = new PassThrough();
    proc.stderr = new PassThrough();
    proc.kill = () => proc.emit('exit', 0);
    calls.push({ args, env: opts.env, cwd: opts.cwd, proc });
    const out = (o) => proc.stdout.write(`${JSON.stringify(o)}\n`);
    let buf = '';
    proc.stdin.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (m.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
        if (m.type === 'user') {
          out({ type: 'system', subtype: 'init', session_id: 'sess-1', model: 'x', cwd: opts.cwd });
          out({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' } } });
        }
        if (m.type === 'control_response') {
          out({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Done: listed files' }] } });
          out({ type: 'result', subtype: 'success', is_error: false });
        }
      }
    });
    return proc;
  };
}

async function withServer(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phone-test-'));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  const calls = [];
  const accts = [
    { key: 'k1', label: 'One', configDir: path.join(dir, 'one'), signedIn: true, weeklyPercent: 10, sessionPercent: 5 },
    { key: 'k2', label: 'Two', configDir: path.join(dir, 'two'), signedIn: true, weeklyPercent: 50, sessionPercent: 5 },
  ];
  const host = {
    log: { info() {}, warn() {} },
    claudeCommand: () => 'claude',
    accounts: () => accts,
    sessions: () => [{ id: 'old', title: 'Old chat', cwd: work, mtimeMs: 1 }],
    storeFile: () => path.join(dir, 'phone.json'),
    mediaDir: path.join(__dirname, '..', 'media'),
    port: () => 0,
    onUsage() {},
    onChatChanged() {},
  };
  const server = new ph.PhoneServer(host, { spawnFn: fakeClaude(calls), addresses: () => [] });
  // Listen on a free port picked by the system.
  const srv = await server.listenOn('127.0.0.1', 0);
  server.servers = [srv];
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = async (p, body, key) => {
    const r = await fetch(base + p, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(key ? { 'X-Key': key } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: r.headers.get('content-type').includes('json') ? await r.json() : await r.text() };
  };
  try {
    await fn({ server, call, calls, work, dir, accts });
  } finally {
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('pairing, then a chat with a permission prompt, on the project account, then a switch', async () => {
  await withServer(async ({ server, call, calls, work, accts }) => {
    assert.equal((await call('/')).status, 200, 'the page loads without a key');
    assert.equal((await call('/api/state')).status, 401, 'nothing else without a key');
    assert.equal((await call('/api/pair', { code: '000000' })).status, 401);

    const code = server.pairingCode();
    const paired = await call('/api/pair', { code });
    assert.equal(paired.status, 200);
    const key = paired.data.key;
    assert.equal((await call('/api/state', null, 'wrong')).status, 401);

    const st = await call('/api/state', null, key);
    assert.equal(st.data.projects[0].account, 'k1', 'most limit left (10% used)');
    assert.equal(JSON.stringify(st.data).includes(accts[0].configDir), false);

    // Choose account Two for this project.
    assert.equal((await call('/api/project-account', { cwd: work, account: 'k2' }, key)).status, 200);
    const open = await call('/api/open', { cwd: work }, key);
    assert.equal(open.data.account, 'k2');

    await call('/api/send', { chat: open.data.id, text: 'list files' }, key);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].env.CLAUDE_CONFIG_DIR, accts[1].configDir, 'runs on the project account');
    assert.equal(calls[0].cwd, work);

    let evs = (await call(`/api/events?chat=${open.data.id}&after=0`, null, key)).data.events;
    const perm = evs.find((e) => e.ev.t === 'permission');
    assert.ok(perm, 'the permission prompt reaches the phone');
    await call('/api/permission', { chat: open.data.id, requestId: 'perm-1', decision: 'allow' }, key);
    let last = evs[evs.length - 1].seq;
    for (let i = 0; i < 5 && !evs.some((e) => e.ev.t === 'done'); i += 1) {
      const more = (await call(`/api/events?chat=${open.data.id}&after=${last}&wait=0`, null, key)).data.events;
      evs = evs.concat(more);
      if (more.length) last = more[more.length - 1].seq;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(evs.some((e) => e.ev.t === 'delta' && /listed files/.test(e.ev.text)));
    assert.ok(evs.some((e) => e.ev.t === 'done'));

    // Switch the chat to account One: the next message starts Claude there, resuming the same chat.
    await call('/api/account', { chat: open.data.id, account: 'k1' }, key);
    await call('/api/send', { chat: open.data.id, text: 'again' }, key);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].env.CLAUDE_CONFIG_DIR, accts[0].configDir);
    assert.equal(calls[1].args[calls[1].args.indexOf('--resume') + 1], 'sess-1');
  });
});

test('a look-alike host and a missing folder are refused; a big body too', async () => {
  await withServer(async ({ server, call, dir }) => {
    const key = (await call('/api/pair', { code: server.pairingCode() })).data.key;
    assert.equal((await call('/api/open', { cwd: path.join(dir, 'nope') }, key)).status, 400);
    const big = await fetch(`http://127.0.0.1:${server.servers[0].address().port}/api/send`, { method: 'POST', headers: { 'X-Key': key }, body: 'x'.repeat(300 * 1024) }).catch(() => ({ status: 0 }));
    assert.ok(big.status !== 200);
    const http = require('http');
    const status = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: server.servers[0].address().port, path: '/api/state', headers: { Host: 'evil.example.com', 'X-Key': key } }, (res) => resolve(res.statusCode));
      req.end();
    });
    assert.equal(status, 403);
  });
});

test('unpairing locks every phone out', async () => {
  await withServer(async ({ server, call }) => {
    const key = (await call('/api/pair', { code: server.pairingCode() })).data.key;
    assert.equal((await call('/api/state', null, key)).status, 200);
    server.unpairAll();
    assert.equal((await call('/api/state', null, key)).status, 401);
  });
});

test('a chat process near a renewal is ended gently: no second process on its session until it is gone, and Stop stays busy until then', async () => {
  await withServer(async ({ server, call, calls, work, accts }) => {
    const key = (await call('/api/pair', { code: server.pairingCode() })).data.key;
    const cred = (expiresAt) => {
      fs.mkdirSync(accts[0].configDir, { recursive: true });
      fs.writeFileSync(path.join(accts[0].configDir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } }));
    };
    cred(Date.now() + 2 * 60e3); // within Claude's 5 minutes: it may be renewing
    const open = await call('/api/open', { cwd: work }, key);
    await call('/api/send', { chat: open.data.id, text: 'hi' }, key);
    const chat = server.chats.get(open.data.id);
    const first = calls[0].proc;
    first.kill = () => (first.killed = true); // this fake ends only when told
    const ending = chat.kill();
    assert.ok(ending, 'given time to end by itself');
    assert.equal(first.stdin.writableEnded, true, 'its input is closed');
    assert.ok(!first.killed, 'not stopped at once');
    const refused = await call('/api/send', { chat: open.data.id, text: 'again' }, key);
    assert.equal(refused.status, 400);
    assert.match(refused.data.error, /still ending/);
    assert.equal(calls.length, 1, 'no second process on the same session');
    first.emit('exit', 0);
    await ending;
    await call('/api/send', { chat: open.data.id, text: 'again' }, key);
    assert.equal(calls.length, 2, 'started once the old one was gone');

    // Stop: busy until the process has ended.
    const second = calls[1].proc;
    second.kill = () => (second.killed = true);
    await new Promise((r) => setTimeout(r, 100));
    chat.permissions.clear(); // left unanswered, so this fake does not finish the reply by itself
    chat.stop();
    await new Promise((r) => setTimeout(r, 3300));
    assert.equal(chat.busy, true, 'still busy while it ends');
    assert.ok(!second.killed);
    second.emit('exit', 0);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(chat.busy, false);
    assert.ok(chat.events.some((e) => e.ev.t === 'note' && e.ev.text === 'Stopped'));

    // A login far from renewal: stopped at once, as before.
    cred(Date.now() + 6 * 3600e3);
    await call('/api/send', { chat: open.data.id, text: 'once more' }, key);
    const third = calls[2].proc;
    third.kill = () => (third.killed = true);
    assert.equal(chat.kill(), null);
    assert.equal(third.killed, true);
  });
});
