const test = require('node:test');
const assert = require('node:assert/strict');
const { parse, rows, summaryText, describe, failedChecks, redact, readFresh, lenient, pool, register } = require('../mcp-status');

const DASH = '\u2014';
const SAMPLE = [
  'Checking MCP server health\u2026',
  '',
  'claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - \u221a Connected',
  `plugin:github:github: https://api.githubcopilot.com/mcp/ (HTTP) - \u00d7 Failed to connect ${DASH} HTTP 400: Error POSTing to endpoint: bad request: Authorization header is badly formatted`,
  'plugin:exa:exa: https://mcp.exa.ai/mcp?client=claude-code-plugin (HTTP) - ! Needs authentication',
  `plugin:shared-mcp:hf: https://huggingface.co/mcp (HTTP) - \u2718 Failed to connect ${DASH} Server rejected the configured Authorization header (HTTP 401).`,
  `plugin:github:github: https://api.githubcopilot.com/mcp/ (HTTP) - ! Connected \u00b7 tools fetch failed ${DASH} Request timed out`,
  'browsers: node D:/Claude/.claude-home/claude-accounts-data/bin/chrome-link.js serve - \u221a Connected',
].join('\n');

test('parse reads every sample line, skipping the header and blank lines', () => {
  const s = parse(SAMPLE);
  assert.equal(s.length, 6);
  assert.deepEqual(s.map((x) => [x.name, x.source, x.label, x.status]), [
    ['claude.ai Claude Docs', 'claude.ai', 'Claude Docs', 'connected'],
    ['plugin:github:github', 'plugin', 'github', 'failed'],
    ['plugin:exa:exa', 'plugin', 'exa', 'auth'],
    ['plugin:shared-mcp:hf', 'plugin', 'hf', 'failed'],
    ['plugin:github:github', 'plugin', 'github', 'warning'],
    ['browsers', 'local', 'browsers', 'connected'],
  ]);
});

test('parse keeps colons in names and targets, and splits the detail', () => {
  const s = parse(SAMPLE);
  assert.equal(s[1].plugin, 'github');
  assert.equal(s[3].plugin, 'shared-mcp');
  assert.equal(s[1].target, 'https://api.githubcopilot.com/mcp/ (HTTP)');
  assert.equal(s[1].detail, 'HTTP 400: Error POSTing to endpoint: bad request: Authorization header is badly formatted');
  assert.equal(s[3].detail, 'Server rejected the configured Authorization header (HTTP 401).');
  assert.equal(s[4].detail, `tools fetch failed ${DASH} Request timed out`);
  assert.equal(s[5].target, 'node D:/Claude/.claude-home/claude-accounts-data/bin/chrome-link.js serve');
  assert.equal(s[0].detail, '');
});

test('parse accepts either console style: check marks and the plain hyphen before the detail', () => {
  const s = parse([
    'a: node a.js - \u2714 Connected',
    'b: node b.js - \u00d7 Failed to connect - spawn ENOENT',
    'c: https://c.example/mcp (HTTP) - \u2718 Failed to connect',
    'd: https://d.example/mcp (HTTP) - ! Needs authentication',
    'e: node e.js - Connected',
  ].join('\r\n'));
  assert.deepEqual(s.map((x) => [x.name, x.status, x.detail]), [
    ['a', 'connected', ''],
    ['b', 'failed', 'spawn ENOENT'],
    ['c', 'failed', ''],
    ['d', 'auth', ''],
    ['e', 'connected', ''],
  ]);
});

test('parse handles a target that contains " - " and Windows drive paths', () => {
  const s = parse('local: node D:\\tools\\my - server\\run.js --x - \u221a Connected');
  assert.equal(s.length, 1);
  assert.equal(s[0].target, 'node D:\\tools\\my - server\\run.js --x');
  assert.equal(s[0].status, 'connected');
});

test('parse never throws on garbage', () => {
  for (const g of [null, undefined, '', 42, {}, '\0\0\0', ': - ', ' - ! Connected', 'x - \u221a Connected', 'No MCP servers configured', 'a'.repeat(5000)]) {
    assert.doesNotThrow(() => parse(g));
  }
  assert.deepEqual(parse('No MCP servers configured'), []);
  assert.deepEqual(parse(' - ! Connected'), []);
});

test('secrets are stripped from targets and details', () => {
  const s = parse('x: https://h.example/mcp?apiKey=abc123&client=cc&token=zzz - \u221a Connected');
  assert.equal(s[0].target, 'https://h.example/mcp?apiKey=***&client=cc&token=***');
  assert.equal(redact('https://h/mcp?exaApiKey=sk-1&auth_code=9&q=hi'), 'https://h/mcp?exaApiKey=***&auth_code=***&q=hi');
  assert.equal(redact('sent Bearer abcdefghijkl1234 to host'), 'sent Bearer *** to host');
  assert.equal(redact('token hf_abcdefghijklmnop used'), 'token *** used');
  assert.equal(redact(null), '');
  const f = parse(`y: https://h/mcp - \u00d7 Failed to connect ${DASH} bad header Bearer abcdefghijkl1234`);
  assert.ok(!f[0].detail.includes('abcdefghijkl1234'));
});

const acct = (n) => ({ key: `D:\\${n}`, label: n });
const srv = (name, status, detail = '') => parse(`${name}: https://x/${name} - ${{ connected: '\u221a Connected', failed: '\u00d7 Failed to connect', auth: '! Needs authentication' }[status]}${detail ? ` ${DASH} ${detail}` : ''}`)[0];

test('rows groups a server across accounts and counts statuses', () => {
  const r = rows([
    { account: acct('A'), servers: [srv('plugin:exa:exa', 'connected'), srv('claude.ai Gmail', 'auth')], error: null },
    { account: acct('B'), servers: [srv('plugin:exa:exa', 'failed', 'boom')], error: null },
    { account: acct('C'), servers: null, error: 'timed out' },
  ]);
  assert.equal(r.length, 2);
  const exa = r.find((x) => x.label === 'exa');
  assert.deepEqual(exa.counts, { connected: 1, failed: 1, auth: 0, warning: 0, unknown: 0 });
  assert.equal(exa.worst, 'failed');
  assert.equal(exa.checked, 2);
  assert.deepEqual(exa.perAccount.map((p) => [p.account, p.status, p.detail]), [['A', 'connected', ''], ['B', 'failed', 'boom']]);
  assert.equal(summaryText(exa, 2), 'connected in 1 of 2 accounts, 1 failed');
});

test('rows sorts problems first, then by source (plugin, local, claude.ai) and label', () => {
  const r = rows([{
    account: acct('A'),
    servers: [
      srv('claude.ai Zed', 'connected'),
      srv('browsers', 'connected'),
      srv('plugin:p:beta', 'connected'),
      srv('plugin:p:alpha', 'connected'),
      srv('claude.ai Docs', 'auth'),
      srv('plugin:p:hf', 'failed'),
    ],
    error: null,
  }]);
  assert.deepEqual(r.map((x) => x.label), ['hf', 'Docs', 'alpha', 'beta', 'browsers', 'Zed']);
});

test('rows counts a server listed twice in one account once, as its worse state', () => {
  const r = rows([{ account: acct('A'), servers: [srv('plugin:g:g', 'connected'), srv('plugin:g:g', 'failed', 'x')], error: null }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].perAccount.length, 1);
  assert.equal(r[0].worst, 'failed');
  assert.equal(r[0].counts.connected, 0);
});

test('summaryText counts against the accounts checked', () => {
  const all = { counts: { connected: 10, failed: 0, auth: 0, warning: 0, unknown: 0 }, worst: 'connected', checked: 10 };
  assert.equal(summaryText(all, 10), 'connected in all 10 accounts');
  const some = { counts: { connected: 7, failed: 1, auth: 2, warning: 0, unknown: 0 }, worst: 'failed', checked: 10 };
  assert.equal(summaryText(some, 10), 'connected in 7 of 10 accounts, 1 failed, 2 need authentication');
  const missing = { counts: { connected: 9, failed: 0, auth: 0, warning: 0, unknown: 0 }, worst: 'connected', checked: 10 };
  assert.equal(summaryText(missing, 10), 'connected in 9 of 10 accounts');
  assert.equal(summaryText({ counts: { connected: 0, failed: 0, auth: 1, warning: 0, unknown: 0 }, worst: 'auth', checked: 1 }, 1), 'needs authentication');
  assert.equal(summaryText(missing), 'connected in 9 of 10 accounts');
});

test('rows tolerates empty or odd input, and failedChecks lists accounts that could not be checked', () => {
  assert.deepEqual(rows(null), []);
  assert.deepEqual(rows([null, {}, { account: acct('A'), servers: null }]), []);
  assert.deepEqual(failedChecks([{ account: acct('A'), servers: [], error: null }, { account: acct('B'), servers: null, error: 'timed out' }, { account: acct('C'), servers: null, error: null }]), [{ account: 'B', error: 'timed out' }, { account: 'C', error: 'Check failed' }]);
});

test('pool runs at most the limit at once and keeps the order of results', async () => {
  let now = 0;
  let peak = 0;
  const r = await pool([1, 2, 3, 4, 5], 2, async (n) => {
    now++;
    peak = Math.max(peak, now);
    await new Promise((res) => setTimeout(res, 5));
    now--;
    return n * 2;
  });
  assert.deepEqual(r, [2, 4, 6, 8, 10]);
  assert.equal(peak, 2);
  assert.deepEqual(await pool([], 2, async () => 1), []);
});

test('parse takes the first status that ends the line or is followed by a separator, and accepts an empty target', () => {
  const s = parse([
    `a: https://a - \u00d7 Failed to connect ${DASH} proxy said - \u221a Connected`,
    'b: https://b - \u221a Connected - note: Needs authentication later',
    'claude.ai Gmail: - ! Needs authentication',
    'claude.ai Drive:  - \u221a Connected',
  ].join('\n'));
  assert.deepEqual(s.map((x) => [x.name, x.status, x.target]), [['a', 'failed', 'https://a'], ['b', 'connected', 'https://b'], ['claude.ai Gmail', 'auth', ''], ['claude.ai Drive', 'connected', '']]);
  assert.equal(s[0].detail, 'proxy said - \u221a Connected');
  assert.equal(s[2].source, 'claude.ai');
  assert.equal(s[2].label, 'Gmail');
});

test('redact also hides user:password in addresses, secret flags, more query names and more token shapes', () => {
  assert.equal(redact('https://user:pw@host/mcp'), 'https://***@host/mcp');
  assert.equal(redact('node s.js --api-key abc123 --port 80'), 'node s.js --api-key *** --port 80');
  assert.equal(redact('node s.js --auth-token=abc123 --x'), 'node s.js --auth-token=*** --x');
  assert.equal(redact('run -password hunter2'), 'run -password ***');
  assert.equal(redact('https://h/mcp?pwd=1&sig=2&signature=3&credential=4&Passphrase=5&ok=6'), 'https://h/mcp?pwd=***&sig=***&signature=***&credential=***&Passphrase=***&ok=6');
  for (const tok of ['ghu_abcdefgh1234', 'ghr_abcdefgh1234', 'glpat-abcdefgh1234', 'xoxb-1234567890-abcd', 'xoxp-1234567890-abcd', 'AKIAABCDEFGHIJKLMNOP']) assert.equal(redact(`use ${tok} now`), 'use *** now', tok);
  assert.equal(redact('https://h/mcp?client=cc'), 'https://h/mcp?client=cc');
  assert.equal(redact(redact('--token abc12345')), '--token ***');
  assert.equal(redact('failed with token=abc12345 and password=hunter2'), 'failed with token=*** and password=***');
});

test('describe names the plugin of a plugin server', () => {
  const [plugin, local] = rows([{ account: acct('A'), servers: [srv('plugin:github:github', 'connected'), srv('github', 'connected')], error: null }]);
  assert.equal(describe(plugin, 1), 'github plugin, connected');
  assert.equal(describe(local, 1), 'connected');
  const two = rows([{ account: acct('A'), servers: [srv('plugin:shared-mcp:hf', 'connected')], error: null }, { account: acct('B'), servers: [], error: null }]);
  assert.equal(describe(two[0], 2), 'shared-mcp plugin, connected in 1 of 2 accounts');
});

test('lenient keeps the list of a run that exited with an error, but not a timeout or an empty run', () => {
  assert.deepEqual(lenient(null, 'list', ''), { stdout: 'list', failed: false, error: '' });
  assert.deepEqual(lenient(Object.assign(new Error('exit 1'), { code: 1 }), 'list', 'warn: x\nmore'), { stdout: 'list', failed: true, error: 'warn: x' });
  assert.throws(() => lenient(Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' }), 'partial', ''), /timed out/);
  assert.throws(() => lenient(Object.assign(new Error('x'), { signal: 'SIGKILL' }), 'partial', ''));
  assert.throws(() => lenient(new Error('spawn claude ENOENT'), '', ''), /ENOENT/);
});

test('readFresh accepts a recent saved result and drops anything missing, old, future or damaged', () => {
  const t = 1000000000000;
  const good = { at: t - 5 * 60000, results: [{ account: { key: 'A', label: 'A' }, servers: [{ name: 'x', label: 'x', source: 'local', plugin: '', target: 'https://h?token=abc', status: 'connected', detail: '' }], error: null }, { account: { label: 'B' }, servers: null, error: 'timed out' }, { nope: 1 }, null] };
  const r = readFresh(good, t);
  assert.equal(r.at, good.at);
  assert.equal(r.results.length, 2);
  assert.equal(r.results[0].servers[0].target, 'https://h?token=***');
  assert.equal(r.results[1].account.key, 'B');
  assert.equal(r.results[1].error, 'timed out');
  assert.equal(readFresh({ ...good, at: t - 11 * 60000 }, t), null);
  assert.equal(readFresh({ ...good, at: t + 10 * 60000 }, t), null);
  for (const bad of [null, undefined, 'x', 5, [], {}, { at: 'now', results: [] }, { at: t, results: 'no' }]) assert.equal(readFresh(bad, t), null);
  const odd = readFresh({ at: t, results: [{ account: { label: 'A' }, servers: [{ name: 'x', label: 'x', status: 'bogus' }, 7, { name: 1 }], error: null }] }, t);
  assert.deepEqual(odd.results[0].servers, []);
});

function fakeVscode() {
  class TreeItem { constructor(label, state) { this.label = label; this.state = state; } }
  const fired = [];
  const bars = [];
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); this.fire = () => fired.push(1); } dispose() {} },
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    window: {
      withProgress: (o, fn) => { bars.push(o.location.viewId); return fn(); },
      createTreeView: (id, o) => ({ dispose() {}, onDidChangeVisibility: () => ({ dispose() {} }), provider: o.treeDataProvider }),
    },
    env: { clipboard: { writeText: () => {} } },
  };
  return { vscode, fired, bars };
}
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const OK = `x: https://x - \u221a Connected\nplugin:p:q: https://q (HTTP) - ! Needs authentication`;

test('a window does not check by itself: it offers a Check item, and one check fills the view', async () => {
  const { vscode, bars } = fakeVscode();
  const calls = [];
  const log = [];
  const saved = [];
  const run = async (a) => {
    calls.push(a.label);
    if (a.label === 'B') throw new Error('timed out with token=abc12345');
    return OK;
  };
  const v = register({ vscode, log: { warn: (m) => log.push(m) }, accounts: () => [{ key: 'A', label: 'A', dir: 'A' }, { key: 'B', label: 'B', dir: 'B' }], run, store: { read: () => null, write: (d) => saved.push(d) } });
  const provider = v.disposables.find((d) => d.provider).provider;
  const first = provider.getChildren();
  assert.deepEqual(first.map((x) => x.label), ['Check MCP servers']);
  assert.equal(first[0].command.command, 'claudeAccounts.mcpRefresh');
  await tick();
  assert.deepEqual(calls, []);
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['Check MCP servers']);

  const done = v.refresh();
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['Checking MCP servers...']);
  await done;
  assert.deepEqual(bars, ['claudeAccounts.mcp']);
  assert.deepEqual(calls.sort(), ['A', 'B']);
  const top = provider.getChildren();
  assert.deepEqual(top.map((t) => t.label), ['Could not check', 'q', 'x']);
  assert.equal(top[0].id, 'mcpmeta|could-not-check');
  assert.ok(top.slice(1).every((t) => t.id.startsWith('mcp|')));
  assert.equal(top[1].description, 'p plugin, needs authentication');
  assert.equal(provider.getChildren(top[1])[0].label, 'A');
  const detail = provider.getChildren(top[0])[0].detail;
  assert.equal(detail, 'timed out with token=***');
  assert.ok(log.every((m) => !m.includes('abc12345')));
  assert.equal(log.length, 1);
  assert.equal(saved.length, 1);
  assert.ok(!JSON.stringify(saved[0]).includes('abc12345'));
  assert.equal(calls.length, 2);
  provider.getChildren();
  assert.equal(calls.length, 2);
});

test('a result another window saved in the last 10 minutes shows at once; an old or damaged one does not', async () => {
  const { vscode } = fakeVscode();
  const t0 = 2000000000000;
  let clock = t0;
  const saved = { at: t0 - 3 * 60000, results: [{ account: { key: 'A', label: 'A' }, servers: parse(OK), error: null }] };
  let file = saved;
  const calls = [];
  const make = () => register({ vscode, log: { warn() {} }, accounts: () => [{ key: 'A', label: 'A', dir: 'A' }], run: async (a) => { calls.push(a.label); return OK; }, store: { read: () => file, write() {} }, now: () => clock });
  let v = make();
  let provider = v.disposables.find((d) => d.provider).provider;
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['q', 'x']);
  assert.deepEqual(calls, []);

  clock = t0 + 8 * 60000; // now 11 minutes old
  v = make();
  provider = v.disposables.find((d) => d.provider).provider;
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['Check MCP servers']);

  file = '{not json';
  v = make();
  provider = v.disposables.find((d) => d.provider).provider;
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['Check MCP servers']);

  const throwing = register({ vscode, log: { warn() {} }, accounts: () => [{ key: 'A', label: 'A', dir: 'A' }], run: async () => OK, store: { read: () => { throw new Error('locked'); }, write() {} } });
  assert.deepEqual(throwing.disposables.find((d) => d.provider).provider.getChildren().map((x) => x.label), ['Check MCP servers']);
});

test('a check that fails as a whole is cached so the view does not loop, and a run that failed with no list is an error for that account', async () => {
  const { vscode } = fakeVscode();
  let n = 0;
  let boom = false;
  const v = register({
    vscode,
    log: { warn() {} },
    accounts: () => {
      n++;
      if (boom) throw new Error('no accounts api token=zzzzzzzz');
      return [{ key: 'A', label: 'A', dir: 'A' }];
    },
    run: async () => ({ stdout: 'Checking MCP server health\u2026\n', failed: true, error: 'exit 1' }),
  });
  const provider = v.disposables.find((d) => d.provider).provider;
  assert.equal(provider.getChildren()[0].label, 'Check MCP servers');
  boom = true;
  await v.refresh();
  const out = provider.getChildren();
  assert.equal(out.length, 1);
  assert.equal(out[0].label, 'Could not check MCP servers');
  assert.equal(out[0].description, 'no accounts api token=***');
  assert.equal(out[0].iconPath.id, 'error');
  const before = n;
  provider.getChildren();
  provider.getChildren();
  assert.equal(n, before);

  boom = false;
  await v.refresh();
  const top = provider.getChildren();
  assert.deepEqual(top.map((x) => x.label), ['Could not check']);
  assert.equal(provider.getChildren(top[0])[0].detail, 'exit 1');
});

test('a result that cannot be saved is still shown', async () => {
  const { vscode } = fakeVscode();
  const v = register({ vscode, log: { warn() {} }, accounts: () => [{ key: 'A', label: 'A', dir: 'A' }], run: async () => OK, store: { read: () => null, write: () => { throw new Error('disk full'); } } });
  const provider = v.disposables.find((d) => d.provider).provider;
  await v.refresh();
  assert.deepEqual(provider.getChildren().map((x) => x.label), ['q', 'x']);
});
