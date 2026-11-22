// The Hand Off flow through the real chat.js with a fake VS Code and a fake `claude`: pick an account, summarise,
// save the summary, and open a new chat on the other account that sends the summary as its first message.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const lib = require('../lib');
const GOOD = '## Goal\nBuild zap\n## Next steps\n1. add done command\n'.padEnd(300, '.');

function setup({ runClaude, quickPick = (items) => items[0] } = {}) {
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-flow-'));
  const shown = { info: [], warn: [], picks: [], docs: [] };
  const panels = [];
  const disposable = { dispose() {} };
  const vscode = {
    ProgressLocation: { Notification: 15 },
    ViewColumn: { Active: -1, Beside: -2 },
    Uri: { file: (p) => ({ fsPath: p }), joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }) },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      onDidChangeActiveTextEditor: () => disposable,
      createWebviewPanel: () => {
        const sent = [];
        let onMsg;
        const panel = {
          title: '',
          webview: { html: '', onDidReceiveMessage: (f) => { onMsg = f; return disposable; }, postMessage: (m) => { sent.push(m); return Promise.resolve(true); }, asWebviewUri: (u) => u, cspSource: 'x' },
          onDidDispose: () => disposable,
          onDidChangeViewState: () => disposable,
          reveal() {},
          dispose() {},
          sent,
          fire: (m) => onMsg(m),
        };
        panels.push(panel);
        return panel;
      },
      showQuickPick: async (items, opts) => { shown.picks.push({ items, opts }); return quickPick(items); },
      withProgress: async (_o, task) => task(),
      showInformationMessage: async (m) => { shown.info.push(m); return undefined; },
      showWarningMessage: async (m) => { shown.warn.push(m); return undefined; },
      showTextDocument: async (u) => shown.docs.push(u.fsPath),
      setStatusBarMessage: () => disposable,
    },
    workspace: { workspaceFolders: [] },
    env: { clipboard: { writeText: async () => {} } },
  };
  const load = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
  };
  delete require.cache[require.resolve('../chat.js')];
  const chat = require('../chat.js');
  const accounts = [
    { key: lib.normalizeDir('C:\\demo\\work'), label: 'Work', account: { label: 'Work', configDir: 'C:\\demo\\work' }, signedIn: true, weeklyPercent: 40, weeklyResetsAt: new Date(Date.now() + 90 * 3600e3).toISOString() },
    { key: lib.normalizeDir('C:\\demo\\pro'), label: 'Pro', account: { label: 'Pro', configDir: 'C:\\demo\\pro' }, signedIn: true, weeklyPercent: 20, weeklyResetsAt: new Date(Date.now() + 20 * 3600e3).toISOString() },
    { key: lib.normalizeDir('C:\\demo\\full'), label: 'Full', account: { label: 'Full', configDir: 'C:\\demo\\full' }, signedIn: true, weeklyPercent: 100, weeklyResetsAt: new Date(Date.now() + 5 * 3600e3).toISOString() },
  ];
  const calls = [];
  chat.init({
    ctx: { subscriptions: [], globalState: { get: (k, d) => d, update: async () => {} }, extensionUri: { fsPath: storage }, globalStorageUri: { fsPath: storage } },
    log: { info() {}, warn() {}, error() {} },
    claudeCommand: () => 'claude',
    activeAccount: () => accounts[0].account,
    handoffModel: () => 'haiku',
    candidates: () => accounts,
    runClaude: async (args, o) => { calls.push({ args, o }); return runClaude ? runClaude(args, o, calls.length) : JSON.stringify({ result: GOOD }); },
    onUsage() {},
    onChatChanged() {},
  });
  return { chat, shown, panels, storage, calls, done: () => { Module._load = load; fs.rmSync(storage, { recursive: true, force: true }); } };
}

/** A chat tab that has had one reply, so it has a session id. */
function openChat(chat, panels) {
  const tab = chat.open({ session: { id: 'sess-1', title: 'Fix checkout', file: '' }, cwd: 'C:\\code\\shop' });
  return { tab, panel: panels[panels.length - 1] };
}

test('hand off: summary written by the chat\'s account, saved, and a new chat on the suggested account starts from it', async () => {
  const t = setup();
  try {
    const { tab } = openChat(t.chat, t.panels);
    await tab.handOff();
    // 1. the cheapest suggestion first: Pro's week resets soonest, Full is out of limit and not offered
    assert.deepEqual(t.shown.picks[0].items.map((i) => i.target.label), ['Pro'], 'the active account is not offered, nor one that is full');
    assert.equal(t.shown.picks[0].items[0].description, 'Suggested');
    // 2. the summary run: a forked copy of the chat, cheap model, run in the chat's folder with its own account
    assert.equal(t.calls.length, 1);
    const a = t.calls[0].args;
    assert.equal(a[a.indexOf('--resume') + 1], 'sess-1');
    assert.ok(a.includes('--fork-session') && a.includes('--no-session-persistence'));
    assert.equal(t.calls[0].o.cwd, 'C:\\code\\shop');
    // 3. saved for the user to read
    const saved = path.join(t.storage, 'handoffs');
    const files = fs.readdirSync(saved);
    assert.equal(files.length, 1);
    assert.match(fs.readFileSync(path.join(saved, files[0]), 'utf8'), /## Goal\nBuild zap/);
    // 4. a new tab opened; once ready it sends the summary as its first message, on the other account
    const next = t.panels[t.panels.length - 1];
    assert.notEqual(next, t.panels[0]);
    await next.fire({ type: 'ready' });
    await new Promise((r) => setTimeout(r, 40));
    const events = next.sent.flatMap((m) => (m.type === 'batch' ? m.items : [m]));
    const note = events.find((m) => m.type === 'event' && m.ev.t === 'note');
    assert.match(note.ev.text, /Handed over from Work with a short summary of "Fix checkout"/);
    const user = events.find((m) => m.type === 'event' && m.ev.t === 'user');
    assert.match(user.ev.text, /--- Hand-off summary ---\n## Goal\nBuild zap/);
    assert.match(t.shown.info.at(-1), /Handed over to Pro/);
  } finally {
    t.done();
  }
});

test('hand off: nothing happens before the first reply, or while Claude is answering', async () => {
  const t = setup();
  try {
    const fresh = t.chat.open({ cwd: 'C:\\code\\shop' });
    await fresh.handOff();
    assert.match(t.shown.info.at(-1), /Send a message first/);
    const { tab } = openChat(t.chat, t.panels);
    tab.busy = true;
    await tab.handOff();
    assert.match(t.shown.info.at(-1), /Wait for the reply/);
    assert.equal(t.calls.length, 0, 'no summary was asked for');
  } finally {
    t.done();
  }
});

test('hand off: cancelling the account choice does nothing', async () => {
  const t = setup({ quickPick: () => undefined });
  try {
    const { tab } = openChat(t.chat, t.panels);
    await tab.handOff();
    assert.equal(t.calls.length, 0);
    assert.equal(t.panels.length, 1, 'no new tab');
  } finally {
    t.done();
  }
});

test('hand off: if the cheap model cannot take the chat, the chat\'s own model is tried; if both fail, nothing opens', async () => {
  const t = setup({
    runClaude: (args, _o, n) => {
      if (n === 1) throw new Error('prompt is too long');
      return JSON.stringify({ result: GOOD });
    },
  });
  try {
    const { tab } = openChat(t.chat, t.panels);
    await tab.handOff();
    assert.equal(t.calls.length, 2);
    assert.equal(t.calls[0].args[t.calls[0].args.indexOf('--model') + 1], 'haiku');
    assert.equal(t.calls[1].args[t.calls[1].args.indexOf('--model') + 1], 'sonnet');
    assert.equal(t.panels.length, 2, 'the new chat opened');
  } finally {
    t.done();
  }
  const bad = setup({ runClaude: () => { throw new Error('Credit balance is too low'); } });
  try {
    const { tab } = openChat(bad.chat, bad.panels);
    await tab.handOff();
    assert.match(bad.shown.warn.at(-1), /Could not hand off: Credit balance is too low/);
    assert.equal(bad.panels.length, 1);
    assert.equal(fs.existsSync(path.join(bad.storage, 'handoffs')), false, 'nothing saved');
  } finally {
    bad.done();
  }
});

test('hand off: with no other account that has room, it says so', async () => {
  const t = setup();
  try {
    const { tab } = openChat(t.chat, t.panels);
    t.chat.init({
      ctx: { subscriptions: [], globalState: { get: (k, d) => d, update: async () => {} }, extensionUri: { fsPath: t.storage }, globalStorageUri: { fsPath: t.storage } },
      log: { info() {}, warn() {}, error() {} },
      claudeCommand: () => 'claude',
      activeAccount: () => ({ label: 'Work', configDir: 'C:\\demo\\work' }),
      handoffModel: () => 'haiku',
      candidates: () => [{ key: 'full', label: 'Full', signedIn: true, weeklyPercent: 100 }],
      runClaude: async () => GOOD,
      onUsage() {},
      onChatChanged() {},
    });
    await tab.handOff();
    assert.match(t.shown.info.at(-1), /No other signed-in account has limit left/);
  } finally {
    t.done();
  }
});
