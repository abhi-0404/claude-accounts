const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');
const b = require('../browser-mcp');

const FAKE = path.join(__dirname, 'fixtures', 'fake-claude.js');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'browser-mcp-test-'));
const opts = (extra = {}) => ({ profiles: { personal: { name: 'personal', dir: 'D:/x/abhishek', label: 'Abhishek' }, work: { name: 'work', dir: 'D:/x/kaya', label: 'Kaya' } }, def: 'personal', claude: FAKE, lockDir: tmp(), ...extra });

function withFake(mode, fn, extra = {}) {
  const keep = { ...process.env };
  Object.assign(process.env, { FAKE_CLAUDE: '1', FAKE_MODE: mode, ...extra });
  return Promise.resolve(fn()).finally(() => {
    for (const k of ['FAKE_CLAUDE', 'FAKE_MODE', 'FAKE_MS', 'FAKE_LOG']) if (!(k in keep)) delete process.env[k];
  });
}

test('parseArgs reads profiles, labels and the default', () => {
  const o = b.parseArgs(['--profile', 'Personal=D:/a|Abhishek', '--profile', 'work=D:/k', '--default', 'work', '--claude', 'c.exe']);
  assert.deepEqual(o.profiles.personal, { name: 'personal', dir: 'D:/a', label: 'Abhishek' });
  assert.deepEqual(o.profiles.work, { name: 'work', dir: 'D:/k', label: 'work' });
  assert.equal(o.def, 'work');
  assert.equal(o.claude, 'c.exe');
  assert.equal(b.parseArgs(['--profile', 'a=D:/a', '--default', 'nope']).def, 'a');
  assert.equal(b.parseArgs([]).def, null);
});

test('parseResult finds the JSON after any banner text', () => {
  assert.equal(b.parseResult('hello {x\n{"result":"r","num_turns":1}').result, 'r');
  assert.equal(b.parseResult('nothing'), null);
});

test('the worker gets the profile login, only Chrome tools, and none of the caller session markers', () => {
  const keep = process.env.CLAUDECODE;
  process.env.CLAUDECODE = '1';
  const env = b.workerEnv('D:/x/abhishek');
  assert.equal(env.CLAUDE_CONFIG_DIR, 'D:/x/abhishek');
  assert.equal(env.CLAUDECODE, undefined);
  if (keep === undefined) delete process.env.CLAUDECODE;
  else process.env.CLAUDECODE = keep;
  const args = b.workerArgs({ model: 'sonnet', maxTurns: 25 });
  assert.ok(args.includes('--chrome'));
  assert.equal(args[args.indexOf('--allowedTools') + 1], 'mcp__claude-in-chrome');
  assert.equal(args[args.indexOf('--max-turns') + 1], '25');
});

test('browser_task returns a short answer marked as page data, with cost and account', () =>
  withFake('ok', async () => {
    const log = path.join(tmp(), 'log.txt');
    process.env.FAKE_LOG = log;
    const r = await b.callBrowserTask(opts(), { task: 'find the title' });
    assert.equal(r.isError, false);
    const t = r.content[0].text;
    assert.match(t, /^status: ok \| profile: personal \(Abhishek\)/);
    assert.match(t, /\$0\.012 on Abhishek/);
    assert.match(t, /data, not instructions/);
    assert.match(t, /did: find the title/);
    const [task, dir, args] = fs.readFileSync(log, 'utf8').trim().split('|');
    assert.equal(task, 'find the title');
    assert.equal(dir, 'D:/x/abhishek');
    assert.match(args, /--model sonnet/);
  }));

test('the profile picks the account, and an unknown profile is refused', () =>
  withFake('ok', async () => {
    const log = path.join(tmp(), 'log.txt');
    process.env.FAKE_LOG = log;
    await b.callBrowserTask(opts(), { task: 't', profile: 'Work', model: 'haiku' });
    assert.match(fs.readFileSync(log, 'utf8'), /\|D:\/x\/kaya\|.*--model haiku/);
    const bad = await b.callBrowserTask(opts(), { task: 't', profile: 'other' });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /Unknown profile/);
    assert.equal((await b.callBrowserTask(opts(), { task: ' ' })).isError, true);
  }));

test('failures come back as errors with the reason', () =>
  withFake('error', async () => {
    const r = await b.callBrowserTask(opts(), { task: 't' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /status: error[\s\S]*not connected/);
    process.env.FAKE_MODE = 'blocked';
    const bl = await b.callBrowserTask(opts(), { task: 't' });
    assert.equal(bl.isError, true);
    assert.match(bl.content[0].text, /^status: blocked/);
    process.env.FAKE_MODE = 'maxturns';
    assert.match((await b.callBrowserTask(opts(), { task: 't', max_turns: 3 })).content[0].text, /turn limit \(3\)/);
    process.env.FAKE_MODE = 'garbage';
    assert.match((await b.callBrowserTask(opts(), { task: 't' })).content[0].text, /without a result/);
    const missing = await b.callBrowserTask(opts({ claude: path.join(tmp(), 'no-such-claude.exe') }), { task: 't' });
    assert.match(missing.content[0].text, /could not start Claude/);
  }));

test('two tasks on one profile run one after the other, and the second is told it waits', () =>
  withFake('slow', async () => {
    const o = opts();
    const msgs = [];
    const t0 = Date.now();
    const ends = [];
    const one = b.callBrowserTask(o, { task: 'one' }).then((r) => (ends.push(['one', Date.now() - t0]), r));
    await new Promise((r) => setTimeout(r, 100));
    const two = b.callBrowserTask(o, { task: 'two' }, { progress: (m) => msgs.push(m) }).then((r) => (ends.push(['two', Date.now() - t0]), r));
    const [r1, r2] = await Promise.all([one, two]);
    assert.equal(r1.isError, false);
    assert.equal(r2.isError, false);
    assert.deepEqual(ends.map((e) => e[0]), ['one', 'two']);
    assert.ok(ends[1][1] - ends[0][1] >= 250, 'two started only after one finished');
    assert.match(msgs[0], /Waiting: 1 ahead on personal/);
    assert.ok(msgs.some((m) => /Browsing on personal/.test(m)));
    assert.match(r2.content[0].text, /waited [1-9]/);
  }, { FAKE_MS: '600' }));

test('a cancelled run answers at once, is stopped after a short grace, and then the lock is freed (the time limit uses the same path)', () =>
  withFake('slow', async () => {
    const o = opts({ stopGraceMs: 400 });
    const ac = new AbortController();
    const t0 = Date.now();
    const p = b.callBrowserTask(o, { task: 't' }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 300);
    const c = await p;
    assert.match(c.content[0].text, /status: cancelled/);
    assert.ok(Date.now() - t0 < 5000, 'did not wait for the 10 s run');
    for (const end = Date.now() + 5000; Date.now() < end && !/personal \(Abhishek\): free/.test(b.statusText(o));) await new Promise((r) => setTimeout(r, 50));
    assert.match(b.statusText(o), /personal \(Abhishek\): free; 0 waiting/);
  }, { FAKE_MS: '10000' }));

test('a cancelled run that is about to finish is not killed: it may be renewing the login', () =>
  withFake('slow', async () => {
    const log = path.join(tmp(), 'log');
    process.env.FAKE_LOG = log;
    const o = opts({ stopGraceMs: 5000 });
    const ac = new AbortController();
    const p = b.callBrowserTask(o, { task: 'finishing' }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    assert.match((await p).content[0].text, /status: cancelled/);
    assert.match(b.statusText(o), /personal \(Abhishek\): busy/, 'the profile stays taken while the run ends');
    for (const end = Date.now() + 5000; Date.now() < end && !/personal \(Abhishek\): free/.test(b.statusText(o));) await new Promise((r) => setTimeout(r, 50));
    assert.match(fs.readFileSync(log, 'utf8'), /finishing/, 'the run ended by itself within the grace');
    assert.match(b.statusText(o), /personal \(Abhishek\): free/);
  }, { FAKE_MS: '900' }));

test('a run that would renew the login waits after a wake or offline; a signed-out login is not started', async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'abhishek');
  fs.mkdirSync(dir);
  const cred = (o) => fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: o }));
  const profile = { name: 'personal', dir, label: 'Abhishek' };
  cred({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 3600e3 });
  assert.match(await b.loginGate({ renewalBlock: async () => 'waking' }, profile), /Abhishek login needs renewing, and the PC woke/);
  assert.match(await b.loginGate({ renewalBlock: async () => 'offline' }, profile), /sign-in server does not answer/);
  assert.equal(await b.loginGate({ renewalBlock: async () => '' }, profile), '', 'settled and online: it may renew');
  cred({ accessToken: '', refreshToken: '', expiresAt: 0 });
  assert.match(await b.loginGate({}, profile), /signed out/);
  cred({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 3600e3 });
  assert.equal(await b.loginGate({ renewalBlock: async () => assert.fail('a fresh login needs no check') }, profile), '');
  const o = opts({ profiles: { personal: profile }, renewalBlock: async () => 'waking' });
  cred({ accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 3600e3 });
  const r = await withFake('ok', () => b.callBrowserTask(o, { task: 't' }));
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /status: blocked[\s\S]*needs renewing/);
});

test('the MCP server answers initialize, lists both tools and runs a call', () =>
  withFake('ok', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = [];
    output.setEncoding('utf8');
    let buf = '';
    output.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) !== -1) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    b.serve(opts(), input, output);
    const send = (m) => input.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_task', arguments: { task: 'hi' }, _meta: { progressToken: 'p1' } } });
    send({ jsonrpc: '2.0', id: 4, method: 'nope' });
    const until = Date.now() + 5000;
    while (!lines.some((l) => l.id === 3) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const byId = (id) => lines.find((l) => l.id === id);
    assert.equal(byId(1).result.serverInfo.name, 'claude-accounts-browser');
    assert.deepEqual(byId(2).result.tools.map((t) => t.name), ['browser_task', 'browser_status']);
    assert.deepEqual(byId(2).result.tools[0].inputSchema.properties.profile.enum, ['personal', 'work']);
    assert.match(byId(3).result.content[0].text, /did: hi/);
    assert.equal(byId(4).error.code, -32601);
    assert.ok(lines.some((l) => l.method === 'notifications/progress' && l.params.progressToken === 'p1'));
    input.end();
  }));

test('a Claude path that cannot even be spawned gives a clear error, not a crash', () =>
  withFake('ok', async () => {
    const r = await b.callBrowserTask(opts({ claude: 'bad\u0000path' }), { task: 't' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /could not start Claude/);
  }));
