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
  const stop = c.serve({ input, output, me: path.join(cf.home, account), conf: cf, idleMs: 150, ...extra });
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
  assert.equal((await s.call('navigate', { url: 'u', browser: 'Kaya Work' })).content[0].text, 'navigate on abab2222 {"url":"u"}');
  assert.equal((await s.call('navigate', { url: 'v', browser: 'abhi' })).content[0].text, 'navigate on bbbb3333 {"url":"v"}');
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

test('two accounts take turns on one browser, and unlinking stops use at once', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi to Kaya Work');
  const a = server(cf, 'naitik', { idleMs: 700 });
  const b = server(cf, 'abhi', { waitMs: 5000 });
  t.after(a.stop);
  t.after(b.stop);
  await a.call('navigate', {});
  assert.match((await b.call('browser_links')).content[0].text, /in use by Naitik/);
  const t0 = Date.now();
  assert.match((await b.call('navigate', {})).content[0].text, /abab2222/);
  assert.ok(Date.now() - t0 > 300, 'waited for the first to let go');
  await run(cf, 'disconnect Abhi from Kaya Work');
  assert.equal((await b.call('navigate', {})).isError, true);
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

test('a call waiting for its turn does not run once its link is gone', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi to Kaya Work');
  const a = server(cf, 'naitik', { idleMs: 1200 });
  const b = server(cf, 'abhi', { waitMs: 8000 });
  t.after(a.stop);
  t.after(b.stop);
  await a.call('navigate', {});
  const waiting = b.call('navigate', {});
  await new Promise((r) => setTimeout(r, 200));
  await run(cf, 'disconnect Abhi from all');
  const r = await waiting;
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /was disconnected/);
});

test('cancelling a wait does not spoil the next call', async (t) => {
  const cf = conf();
  await run(cf, 'Naitik, Abhi to Kaya Work');
  const a = server(cf, 'naitik', { idleMs: 900 });
  const b = server(cf, 'abhi', { waitMs: 8000 });
  t.after(a.stop);
  t.after(b.stop);
  await a.call('navigate', {});
  b.input.write(JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/call', params: { name: 'navigate', arguments: {} } }) + '\n');
  await new Promise((r) => setTimeout(r, 150));
  b.input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 900 } }) + '\nnull\n');
  assert.match((await b.call('navigate', {})).content[0].text, /abab2222/);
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
