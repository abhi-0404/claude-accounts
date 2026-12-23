const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { PassThrough } = require('stream');

process.env.CHROME_LINK_CLAUDE = path.join(__dirname, 'fixtures', 'fake-bridge.js');
process.env.FAKE_BROWSERS = JSON.stringify({
  kaya: [{ deviceId: 'aaaa1111', name: 'Browser 1', isLocal: true }, { deviceId: 'abab2222', name: 'Kaya Work', isLocal: true }],
  abhi: [{ deviceId: 'bbbb3333', name: 'Browser 1', isLocal: true }, { deviceId: 'cccc4444', name: 'Office Mac', isLocal: false }],
});
const c = require('../chrome-link');

const conf = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-chrome-'));
  return { home, accounts: ['Kaya', 'Abhi', 'Naitik'].map((label) => ({ label, dir: path.join(home, label.toLowerCase()) })) };
};
const run = (cf, text, added = []) => c.command(text, { conf: cf, add: (a) => (added.includes(a.label) ? false : Boolean(added.push(a.label))) });
const pairs = (cf) => c.readLinks(cf.home).map((l) => `${path.basename(l.account)}>${l.name}`).sort();

/** A running server for one account, with ask(method, params). */
function server(cf, account, extra = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const seen = [];
  let buf = '';
  let id = 0;
  output.setEncoding('utf8');
  output.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) !== -1) {
      seen.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const stop = c.serve({ input, output, me: path.join(cf.home, account), conf: cf, ...extra });
  const until = async (f, ms = 8000) => {
    const end = Date.now() + ms;
    for (;;) {
      const hit = seen.find(f);
      if (hit || Date.now() > end) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const ask = async (method, params = {}) => {
    const n = ++id;
    input.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
    return (await until((m) => m.id === n)).result;
  };
  const call = async (name, args = {}) => ask('tools/call', { name, arguments: args });
  return { ask, call, until, seen, stop, input };
}

test('what is typed after /chrome', () => {
  const p = (t) => c.parseCommand(t);
  assert.deepEqual(p('Abhishek to Kaya Work'), { action: 'link', accounts: ['Abhishek'], browsers: ['Kaya Work'] });
  assert.deepEqual(p('<Abhishek>, Naitik and Sam to Kaya, Home'), { action: 'link', accounts: ['Abhishek', 'Naitik', 'Sam'], browsers: ['Kaya', 'Home'] });
  assert.deepEqual(p('disconnect A from all'), { action: 'unlink', accounts: ['A'], browsers: ['all'] });
  assert.deepEqual(p('Abhishek to Kaya\n\nJust open my email to check, and report.'), { action: 'link', accounts: ['Abhishek'], browsers: ['Kaya'] });
  assert.equal(p('list\nthen do this').action, 'list');
  assert.equal(p('').action, 'list');
  assert.equal(p('something').action, 'help');
});

test('links are many to many, and made once', async () => {
  const cf = conf();
  const added = [];
  const out = await run(cf, 'Abhi, Naitik to Kaya Work, Abhi', added);
  assert.equal(out.match(/CONNECTED/g).length, 4, out);
  await run(cf, 'Naitik to Kaya Work', added);
  assert.deepEqual(pairs(cf), ['abhi>Abhi', 'abhi>Kaya Work', 'naitik>Abhi', 'naitik>Kaya Work']);
  assert.deepEqual(added, ['Abhi', 'Naitik']);
  assert.match(await run(cf, 'disconnect Naitik from Abhi'), /DISCONNECTED: Naitik from "Abhi"/);
  assert.equal(pairs(cf).length, 3);
  const list = await run(cf, '');
  assert.match(list, /Browsers connected now: 3/, 'a browser on another computer is not counted');
  assert.match(list, /"Kaya Work" .*linked to Abhi, Naitik/);
});

test('a wrong account, a closed browser or an unclear name links nothing and says why', async () => {
  const cf = conf();
  assert.match(await run(cf, 'Nobody to Kaya'), /FAILED: no account called Nobody/);
  assert.match(await run(cf, 'Abhi to Nowhere'), /FAILED: no connected browser called "Nowhere"/);
  assert.match(c.pickBrowsers([{ name: 'x', ownerLabel: 'K', deviceId: '1' }, { name: 'y', ownerLabel: 'K', deviceId: '2' }], 'k').length + '', /2/);
  assert.deepEqual(pairs(cf), []);
});

test('unnamed browsers are called by their account, and equal names are told apart', () => {
  const n = c.nameBrowsers([{ name: 'Browser 1', ownerLabel: 'K', deviceId: 'aaaa1' }, { name: 'Home', ownerLabel: 'K', deviceId: 'bbbb1' }, { name: 'home', ownerLabel: 'A', deviceId: 'cccc1' }]).map((b) => b.name);
  assert.deepEqual(n, ['K', 'Home bbbb', 'home cccc']);
});

test('an account gets exactly its linked browsers, and each call goes to the one named', async (t) => {
  const cf = conf();
  const s = server(cf, 'naitik');
  t.after(s.stop);
  assert.deepEqual((await s.ask('tools/list')).tools.map((x) => x.name), ['browser_links'], 'nothing before a link');
  await run(cf, 'Naitik to Kaya Work, Abhi');
  assert.ok(await s.until((m) => m.method === 'notifications/tools/list_changed'), 'a running chat is told');
  const tools = (await s.ask('tools/list')).tools;
  assert.deepEqual(tools.map((x) => x.name), ['browser_links', 'navigate', 'browser_batch']);
  assert.deepEqual(tools[1].inputSchema.properties.browser.enum, ['Kaya Work', 'Abhi']);
  assert.deepEqual(tools[1].inputSchema.required, ['browser']);
  assert.match((await s.call('navigate', { url: 'u', browser: 'Kaya Work' })).content.at(-1).text, /^navigate on abab2222 \{"url":"u","tabId":\d+\}$/);
  assert.match((await s.call('navigate', { url: 'v', browser: 'abhi' })).content.at(-1).text, /^navigate on bbbb3333 \{"url":"v","tabId":\d+\}$/);
  assert.match((await s.call('navigate', { url: 'v' })).content[0].text, /Say which browser/);
  assert.match((await s.call('navigate', { browser: 'Kaya' })).content[0].text, /not linked to Naitik/);
});

test('a chat cannot move itself to another browser', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  const s = server(cf, 'naitik');
  t.after(s.stop);
  assert.equal((await s.call('select_browser', { deviceId: 'aaaa1111' })).isError, true);
  assert.equal((await s.call('browser_batch', { actions: [{ name: 'mcp__x__select_browser' }] })).isError, true);
  assert.match((await s.call('navigate', {})).content[0].text, /abab2222/, 'one browser needs no name');
});

test('many chats use one browser at the same time, and unlinking stops use at once', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi, Kaya to Kaya Work');
  const chats = ['naitik', 'abhi', 'kaya', 'naitik'].map((x) => server(cf, x)); // also two chats of one account
  for (const s of chats) t.after(s.stop);
  process.env.FAKE_SLOW = path.join(cf.home, 'slow');
  process.env.FAKE_SLOW_MS = '1500';
  t.after(() => {
    delete process.env.FAKE_SLOW;
    delete process.env.FAKE_SLOW_MS;
  });
  await Promise.all(chats.map((s) => s.call('navigate', {}))); // bridges up
  const r = await Promise.all(chats.map((s) => s.call('slow_call', {})));
  assert.deepEqual(r.map((x) => x.content[0].text), Array(4).fill('slow done'));
  const times = fs.readFileSync(process.env.FAKE_SLOW, 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
  assert.equal(times.length, 4);
  assert.ok(Math.max(...times.map((x) => x[0])) < Math.min(...times.map((x) => x[1])), 'all four ran at the same moment');
  await run(cf, 'disconnect Abhi from Kaya Work');
  assert.equal((await chats[1].call('navigate', {})).isError, true);
  assert.match((await chats[0].call('navigate', {})).content[0].text, /abab2222/, 'the others go on');
});

test('a tab belongs to the chat that uses it; another chat is told to open its own, without waiting', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi to Kaya Work');
  const a = server(cf, 'naitik');
  const b = server(cf, 'abhi');
  t.after(a.stop);
  t.after(b.stop);
  const tab = Number((await a.call('tabs_create_mcp')).content[0].text.match(/Tab ID: (\d+)/)[1]);
  assert.match((await b.call('browser_links')).content[0].text, /in use by Naitik, and you can use it at the same time/);
  assert.match((await b.call('tabs_context_mcp')).content.at(-1).text, new RegExp(`In use by other chats now: ${tab} \\(Naitik\\)`));
  assert.doesNotMatch((await a.call('tabs_context_mcp')).content.at(-1).text, /In use by other chats now/);
  for (const [name, args] of [['navigate', { tabId: tab }], ['navigate', { tabId: String(tab) }], ['browser_batch', { actions: [{ name: 'navigate', input: { tabId: tab } }] }], ['tabs_close_mcp', { tabId: tab }]]) {
    const r = await b.call(name, args);
    assert.equal(r.isError, true, name);
    assert.match(r.content[0].text, /in use by another chat \(Naitik\)\. Open your own with tabs_create_mcp/);
  }
  assert.match((await a.call('navigate', { tabId: tab })).content[0].text, /navigate on abab2222/);
  assert.equal((await b.call('navigate', { tabId: 99 })).isError, undefined, 'a tab nobody uses is free');
  await a.call('tabs_close_mcp', { tabId: tab });
  assert.equal((await b.call('navigate', { tabId: tab })).isError, undefined, 'let go when closed');
  assert.match((await a.call('navigate', { tabId: 99 })).content[0].text, /in use by another chat \(Abhi\)/);
  b.stop();
  assert.equal((await a.call('navigate', { tabId: 99 })).isError, undefined, 'let go when the chat ends');
});

test('tabs of a chat that crashed or went quiet are free again', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  const file = path.join(path.dirname(c.linksFile(cf.home)), 'chrome-tabs.json');
  const tab = (at, pid) => ({ chat: 'other', pid, owner: 'Abhi', at });
  fs.writeFileSync(file, JSON.stringify({ tabs: { 'abab2222|1': tab(Date.now(), 2 ** 30), 'abab2222|2': tab(Date.now() - 11 * 60000, process.pid), 'abab2222|3': tab(Date.now(), process.pid) } }));
  const s = server(cf, 'naitik');
  t.after(s.stop);
  assert.deepEqual(c.tabUsers(cf.home, 'abab2222'), ['Abhi']);
  assert.equal((await s.call('navigate', { tabId: 1 })).isError, undefined, 'its process is gone');
  assert.equal((await s.call('navigate', { tabId: 2 })).isError, undefined, 'not used for 10 minutes');
  assert.equal((await s.call('navigate', { tabId: 3 })).isError, true, 'still in use');
});

test('a browser that was closed gives a clear error', async (t) => {
  const cf = conf();
  fs.mkdirSync(path.dirname(c.linksFile(cf.home)), { recursive: true });
  fs.writeFileSync(c.linksFile(cf.home), JSON.stringify({ links: [{ account: path.join(cf.home, 'naitik'), owner: path.join(cf.home, 'kaya'), deviceId: 'gone', name: 'Old' }] }));
  const s = server(cf, 'naitik');
  t.after(s.stop);
  assert.match((await s.call('navigate', {})).content[0].text, /"Old" is not connected/);
});

test('a browser that goes away is never replaced by another one', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  const s = server(cf, 'naitik');
  t.after(s.stop);
  process.env.FAKE_AUTOPICK = path.join(cf.home, 'picked');
  process.env.FAKE_GONE = path.join(cf.home, 'gone');
  t.after(() => {
    delete process.env.FAKE_AUTOPICK;
    delete process.env.FAKE_GONE;
  });
  assert.match((await s.call('navigate', {})).content[0].text, /abab2222/);
  assert.match((await s.call('navigate', {})).content[0].text, /abab2222/, 'selected again after the bridge picked another');
  fs.writeFileSync(process.env.FAKE_GONE, 'abab2222');
  assert.match((await s.call('navigate', {})).content[0].text, /not connected/);
});

test('tabs made and closed inside a batch count too', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi to Kaya Work');
  process.env.FAKE_BATCH = '1';
  t.after(() => delete process.env.FAKE_BATCH);
  const a = server(cf, 'naitik');
  const b = server(cf, 'abhi');
  t.after(a.stop);
  t.after(b.stop);
  await a.call('browser_batch', { actions: [{ name: 'tabs_create_mcp', input: {} }] });
  assert.match((await b.call('navigate', { tabId: 555 })).content[0].text, /in use by another chat \(Naitik\)/);
  delete process.env.FAKE_BATCH;
  await a.call('navigate', { tabId: 556 });
  await a.call('browser_batch', { actions: [{ name: 'tabs_close_mcp', input: { tabId: 556 } }] });
  assert.equal((await b.call('navigate', { tabId: 556 })).isError, undefined);
});

test('making the tab group is done by one chat at a time, and a stuck turn stops nobody for long', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  const s = server(cf, 'naitik');
  t.after(s.stop);
  await s.call('navigate', { tabId: 1 }); // bridge up
  const dir = path.join(path.dirname(c.linksFile(cf.home)), 'locks', 'chrome');
  const lock = await require('../broker').acquire('group-abab2222', { dir, owner: 'Abhi', task: 'test' });
  let done = false;
  const waiting = s.call('tabs_context_mcp', { createIfEmpty: true }).then((r) => (done = true) && r);
  assert.equal((await s.call('navigate', { tabId: 1 })).isError, undefined, 'other calls do not wait');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false);
  lock.release();
  assert.equal((await waiting).isError, undefined);
});

test('a cancelled call does not spoil the next one', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  const s = server(cf, 'naitik');
  t.after(s.stop);
  await s.call('navigate', {}); // bridge up, so the call is under way when it is cancelled
  s.input.write(JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/call', params: { name: 'slow_call', arguments: {} } }) + '\n');
  await new Promise((r) => setTimeout(r, 100));
  s.input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 900 } }) + '\nnull\n');
  assert.match((await s.call('navigate', {})).content[0].text, /abab2222/);
  assert.match((await s.until((m) => m.id === 900)).result.content[0].text, /cancelled/);
});

test('disconnecting by name takes the exact name, not everything of that account', async () => {
  const cf = conf();
  await run(cf, 'Naitik to all');
  assert.deepEqual(pairs(cf), ['naitik>Abhi', 'naitik>Kaya', 'naitik>Kaya Work']);
  await run(cf, 'disconnect Naitik from Kaya');
  assert.deepEqual(pairs(cf), ['naitik>Abhi', 'naitik>Kaya Work']);
});

test('a busy links file is not an empty one', async () => {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  assert.equal(pairs(cf).length, 1);
  fs.writeFileSync(c.linksFile(cf.home), '{"links":[');
  assert.equal(pairs(cf).length, 1);
});

test('the command file keeps what was typed away from the shell', () => {
  const t = c.commandFile('D:\\x\\chrome-link.js');
  assert.match(t, /node "D:\/x\/chrome-link\.js" cmd <<'CHROME_COMMAND_END'\n\$ARGUMENTS\nCHROME_COMMAND_END/);
});

test('"open <site>" is done by the command; anything more is left to the chat', () => {
  const o = c.siteToOpen;
  assert.equal(o('This is just for testing purposes. Just open my email in a browser.'), 'https://mail.google.com');
  assert.equal(o('open example.com'), 'https://example.com/');
  assert.equal(o('open https://example.com/a?b=1'), 'https://example.com/a?b=1');
  for (const t of ['open my email and reply to Sam', 'open gmail, then read it', 'check my mail', 'open javascript:alert(1)', 'open file:///c:/x', '']) assert.equal(o(t), null, t);
  assert.deepEqual(c.parseCommand('Abhishek to Kaya Work open gmail'), { action: 'link', accounts: ['Abhishek'], browsers: ['Kaya Work'], task: 'open gmail' });
});

test('a second link asks only the account that has the browser, and still refuses one that is gone', async (t) => {
  const cf = conf();
  await run(cf, 'list');
  const spawned = [];
  const was = process.env.FAKE_SPAWNS;
  process.env.FAKE_SPAWNS = path.join(cf.home, 'spawns');
  t.after(() => (was === undefined ? delete process.env.FAKE_SPAWNS : (process.env.FAKE_SPAWNS = was)));
  assert.match(await run(cf, 'Naitik to Kaya Work'), /CONNECTED/);
  spawned.push(...fs.readFileSync(process.env.FAKE_SPAWNS, 'utf8').trim().split('\n'));
  assert.deepEqual(spawned, ['kaya']);
  process.env.FAKE_GONE = path.join(cf.home, 'gone');
  t.after(() => delete process.env.FAKE_GONE);
  fs.writeFileSync(process.env.FAKE_GONE, 'abab2222');
  assert.match(await run(cf, 'Abhi to Kaya Work'), /FAILED: no connected browser called "Kaya Work"/);
});

test('connect and open in one go, in the right browser', async () => {
  const cf = conf();
  const out = await run(cf, 'Naitik to Kaya Work\n\nJust open my email in a browser.');
  assert.match(out, /CONNECTED: Naitik to "Kaya Work"/);
  assert.match(out, /OPENED: https:\/\/mail\.google\.com in "Kaya Work"/);
});

// ---------- the owner's login is never renewed by a bridge in the background ----------

/** A login folder whose access token runs out at expiresAt (fake tokens: nothing here is a real login). */
function login(dir, expiresAt) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } }));
}
const spawnsIn = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
function countSpawns(t, cf) {
  const was = process.env.FAKE_SPAWNS;
  process.env.FAKE_SPAWNS = path.join(cf.home, 'spawns');
  t.after(() => (was === undefined ? delete process.env.FAKE_SPAWNS : (process.env.FAKE_SPAWNS = was)));
  return () => spawnsIn(process.env.FAKE_SPAWNS);
}

test('the login check reads only the expiry: idle once run out, soon within 10 minutes, empty without tokens, unknown without a file', () => {
  const cf = conf();
  const now = Date.now();
  const dir = path.join(cf.home, 'kaya');
  assert.equal(c.ownerIdle(dir, now), '', 'no file: unknown, a bridge may start as before');
  login(dir, now + 9 * 60000);
  assert.equal(c.ownerIdle(dir, now), 'soon');
  login(dir, now - 60000);
  assert.equal(c.ownerIdle(dir, now), 'idle');
  login(dir, now + 11 * 60000);
  assert.equal(c.ownerIdle(dir, now), '');
  fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: '', refreshToken: '', expiresAt: 0 } }));
  assert.equal(c.ownerIdle(dir, now), 'empty');
  fs.writeFileSync(path.join(dir, '.credentials.json'), '{"claudeAiOauth": {');
  assert.equal(c.ownerIdle(dir, now), 'busy');
});

test('no bridge starts for an idle login: the call says how to renew it, and nothing is spawned', async (t) => {
  const cf = conf();
  const spawns = countSpawns(t, cf);
  await run(cf, 'Naitik to Kaya Work');
  const before = spawns().length;
  login(path.join(cf.home, 'kaya'), Date.now() - 60000);
  const b = c.openBridge(path.join(cf.home, 'kaya'), undefined, 'Kaya');
  await assert.rejects(b.ready, /login of Kaya is idle.*Open a chat on Kaya, or use Renew login/);
  b.close();
  const s = server(cf, 'naitik');
  t.after(s.stop);
  const r = await s.call('navigate', {});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /login of Kaya is idle/);
  assert.equal(spawns().length, before, 'no bridge was started for the idle login');
  const found = await c.allBrowsers(cf.accounts);
  assert.ok(found.problems.some((p) => /^Kaya: the login of Kaya is idle/.test(p)));
  assert.deepEqual(spawns().slice(before).sort(), ['abhi', 'naitik'], 'the other accounts are still asked');
});

test('a chat starting gets the tool list from the file: no bridge, even when the owner login is idle', async (t) => {
  const cf = conf();
  const spawns = countSpawns(t, cf);
  await run(cf, 'Naitik to Kaya Work');
  const first = server(cf, 'naitik');
  t.after(first.stop);
  assert.deepEqual((await first.ask('tools/list')).tools.map((x) => x.name), ['browser_links', 'navigate', 'browser_batch']);
  assert.ok(c.readTools(cf.home).length, 'the list is kept');
  const before = spawns().length;
  login(path.join(cf.home, 'kaya'), Date.now() - 60000);
  const second = server(cf, 'naitik');
  t.after(second.stop);
  assert.deepEqual((await second.ask('tools/list')).tools.map((x) => x.name), ['browser_links', 'navigate', 'browser_batch']);
  assert.equal(spawns().length, before, 'tools/list started no bridge');
});

test('a closed bridge waits for the answer in progress before its input ends', async () => {
  const b = c.openBridge(path.join(os.tmpdir(), 'kaya'), undefined, 'Kaya');
  await b.ready;
  const slow = b.request('tools/call', { name: 'slow_call', arguments: {} });
  b.close();
  assert.equal((await slow).content[0].text, 'slow done', 'the call was not cut short');
  await assert.rejects(b.request('tools/call', { name: 'navigate', arguments: {} }), /closed/);
});

test('a bridge is not killed when the process that started it ends: it finishes by itself', async (t) => {
  const done = path.join(os.tmpdir(), `ca-finish-${process.pid}-${Date.now()}`);
  t.after(() => fs.rmSync(done, { force: true }));
  const script = `const c = require(${JSON.stringify(path.join(__dirname, '..', 'chrome-link.js'))}); c.openBridge(${JSON.stringify(path.join(os.tmpdir(), 'kaya'))}).ready.then(() => process.exit(0), () => process.exit(1));`;
  require('child_process').execFileSync(process.execPath, ['-e', script], { env: { ...process.env, FAKE_FINISH: done }, windowsHide: true, timeout: 20000 });
  const end = Date.now() + 8000;
  while (!fs.existsSync(done) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  assert.ok(fs.existsSync(done), 'the bridge outlived its parent and ended by itself');
});

test('the message fits the case: run out or running out soon, and whether this chat renews it itself', async (t) => {
  assert.match(c.idleText('Kaya', 'idle'), /is idle \(its access token ran out\).*Open a chat on Kaya, or use Renew login/);
  assert.match(c.idleText('Kaya', 'soon'), /runs out within 10 minutes, and Claude renews it shortly.*Try again in a few minutes/);
  assert.doesNotMatch(c.idleText('Kaya', 'soon'), /ran out/);
  assert.match(c.idleText('Kaya', 'soon', true), /this chat's own account, runs out within 10 minutes, and this chat renews it soon by itself/);
  assert.match(c.idleText('Kaya', 'idle', true), /this chat renews it soon by itself/);
  assert.doesNotMatch(c.idleText('Kaya', 'idle', true), /Open a chat on/);
  assert.match(c.idleText('Kaya', 'empty'), /signed out.*Sign Kaya in again/);
  assert.match(c.idleText('Kaya', 'busy'), /being updated right now/);
  // In a chat on the owner's own account the bridge says the chat renews it.
  const cf = conf();
  await run(cf, 'Kaya to Kaya Work');
  login(path.join(cf.home, 'kaya'), Date.now() + 3 * 60000);
  const s = server(cf, 'kaya');
  t.after(s.stop);
  assert.match((await s.call('navigate', {})).content[0].text, /this chat's own account, runs out within 10 minutes/);
});

test('a kept tool list with broken entries is cleaned, and one with none left counts as no list', () => {
  const cf = conf();
  const file = path.join(path.dirname(c.linksFile(cf.home)), 'chrome-tools.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ tools: [{ name: 'navigate', inputSchema: {} }, null, 'x', { name: 7 }, { description: 'no name' }] }));
  assert.deepEqual(c.readTools(cf.home).map((x) => x.name), ['navigate']);
  fs.writeFileSync(file, JSON.stringify({ tools: [null, { name: '' }] }));
  assert.equal(c.readTools(cf.home), null);
});

/** Chats of one account in several projects, on one browser that behaves like Chrome's tab group. */
async function projects(t, ...names) {
  const cf = conf();
  await run(cf, 'Naitik to Kaya Work');
  process.env.FAKE_GROUP = path.join(cf.home, 'group.json');
  t.after(() => delete process.env.FAKE_GROUP);
  const chats = names.map((project) => server(cf, 'naitik', { project }));
  for (const s of chats) t.after(s.stop);
  const group = () => JSON.parse(fs.readFileSync(process.env.FAKE_GROUP, 'utf8'));
  return { cf, chats, group, drop: () => fs.writeFileSync(process.env.FAKE_GROUP, JSON.stringify({ ...group(), tabs: [] })) };
}
const said = (r) => r.content.map((x) => x.text).join('\n');
const madeTab = (r) => Number((said(r).match(/(?:Tab ID:|tabId) (\d+)/) || [])[1]);

test('projects of one account start together with no tab group: each gets its own tab in one group', async (t) => {
  const { chats, group } = await projects(t, 'shop', 'blog', 'api');
  const made = await Promise.all(chats.map((s) => s.call('tabs_create_mcp')));
  const tabs = made.map(madeTab);
  assert.equal(new Set(tabs).size, 3, made.map(said).join());
  await Promise.all(chats.map((s, i) => s.call('navigate', { tabId: tabs[i], url: `https://p${i}.test` })));
  assert.equal(group().tabs.length, 4, 'one group: its first tab and one tab per project');
  for (const [i, tab] of tabs.entries()) assert.equal(group().tabs.find((x) => x.id === tab).url, `https://p${i}.test`);
  assert.match(said(await chats[1].call('navigate', { tabId: tabs[0], url: 'https://x.test' })), /in use by another chat \(Naitik, project shop\)/);
});

test('opening a page without a tab id never lands on the page of another project', async (t) => {
  const { chats, group } = await projects(t, 'shop', 'blog');
  const r = await Promise.all(chats.map((s, i) => s.call('navigate', { url: `https://p${i}.test` })));
  const tabs = r.map(madeTab);
  assert.notEqual(tabs[0], tabs[1]);
  for (const [i, tab] of tabs.entries()) assert.equal(group().tabs.find((x) => x.id === tab).url, `https://p${i}.test`);
  for (const [name, args] of [['navigate', { url: 'back' }], ['browser_batch', { actions: [{ name: 'navigate', input: { url: 'https://x.test' } }] }]]) assert.match(said(await chats[0].call(name, args)), /Nothing was done: pass the tabId/);
  assert.equal(group().tabs[0].url, '', 'the first tab, shared by all, was not touched');
});

test('the tab that holds the group is not closed while other tabs are open, also inside a batch', async (t) => {
  const { chats: [a, b], group } = await projects(t, 'shop', 'blog');
  const tab = madeTab(await a.call('tabs_create_mcp'));
  const first = group().tabs[0].id;
  const kept = await b.call('tabs_close_mcp', { tabId: first });
  assert.equal(kept.isError, false);
  assert.match(said(kept), /stays open: it holds the tab group/);
  assert.match(said(await b.call('browser_batch', { actions: [{ name: 'tabs_close_mcp', input: { tabId: first } }] })), /Nothing was done/);
  const close = { name: 'tabs_close_mcp', input: { tabId: first } };
  assert.match(said(await b.call('browser_batch', { actions: [close, close] })), /Nothing was done/, 'named twice is still one tab');
  assert.equal((await a.call('navigate', { tabId: tab, url: 'https://a.test' })).isError, undefined);
  await a.call('tabs_close_mcp', { tabId: tab });
  await b.call('tabs_close_mcp', { tabId: first });
  assert.equal(group().tabs.length, 0, 'the last tab may be closed');
});

test('when the group goes away, every project gets its page back in a new tab of one new group', async (t) => {
  const { chats, group, drop } = await projects(t, 'shop', 'blog');
  const tabs = (await Promise.all(chats.map((s, i) => s.call('navigate', { url: `https://p${i}.test` })))).map(madeTab);
  drop();
  const r = await Promise.all(chats.map((s, i) => s.call('get_page_text', { tabId: tabs[i] })));
  const now = r.map((x) => Number(said(x).match(/Your tab is now (\d+)/)[1]));
  for (const [i, x] of r.entries()) {
    assert.equal(x.isError, true, 'the step was not done, and says so');
    assert.match(said(x), new RegExp(`with https://p${i}\\.test open again`));
    assert.match(said(await chats[i].call('get_page_text', { tabId: now[i] })), new RegExp(`at https://p${i}\\.test`));
  }
  assert.equal(group().tabs.length, 3);
  drop();
  const go = await chats[0].call('navigate', { tabId: now[0], url: 'https://next.test' });
  assert.notEqual(go.isError, true, 'going to an address is simply done in the new tab');
  assert.match(said(go), /Use tabId \d+ from now on/);
  assert.match(said(await chats[0].call('get_page_text', { tabId: 9999 })), /is not in Claude's tab group/, 'a tab this chat did not make is not reopened');
});

test('a batch cut off by a lost group keeps its answer and does not say to repeat it', async (t) => {
  const { chats: [a] } = await projects(t, 'shop');
  const tab = madeTab(await a.call('navigate', { url: 'https://a.test' }));
  await a.call('browser_batch', { actions: [{ name: 'navigate', input: { tabId: tab, url: 'https://pay.test' } }] });
  const r = await a.call('browser_batch', { actions: [{ name: 'click', input: { tabId: tab } }, { name: 'lose', input: {} }, { name: 'screenshot', input: { tabId: tab } }] });
  assert.equal(r.isError, true);
  assert.match(said(r), /click done/);
  assert.match(said(r), /may have been done: check before you repeat/);
  assert.doesNotMatch(said(r), /do it again/);
  assert.match(said(r), /with https:\/\/pay\.test open again/, 'the address of the last batch, not an older one');
});

test('calls at once on one lost tab share one new tab, and the old id keeps leading there', async (t) => {
  const { chats: [a], group, drop } = await projects(t, 'shop');
  const tab = madeTab(await a.call('navigate', { url: 'https://a.test' }));
  drop();
  const r = await Promise.all([1, 2, 3].map(() => a.call('get_page_text', { tabId: tab })));
  const now = r.map((x) => said(x).match(/Your tab is now (\d+)/)[1]);
  assert.equal(new Set(now).size, 1);
  assert.equal(group().tabs.length, 2);
  assert.match(said(await a.call('get_page_text', { tabId: tab })), new RegExp(`Your tab is now ${now[0]}`));
});

test('a tab the user closed is not opened again while the group is still there', async (t) => {
  const { chats: [a], group } = await projects(t, 'shop');
  const tab = madeTab(await a.call('navigate', { url: 'https://a.test' }));
  fs.writeFileSync(process.env.FAKE_GROUP, JSON.stringify({ ...group(), tabs: group().tabs.filter((x) => x.id !== tab) }));
  assert.match(said(await a.call('get_page_text', { tabId: tab })), /was closed, maybe by the user/);
  assert.equal(group().tabs.length, 1);
});
