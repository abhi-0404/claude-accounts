// Each VS Code window keeps its own Claude account: a switch in one window must not write the account to
// user-wide settings (all windows share those, and a change there reloads every open Claude chat everywhere).
// Loads the real extension.js inside a small fake VS Code, one "window" at a time.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

process.env.CLAUDE_ACCOUNTS_NO_TASK = '1'; // the extension must never register the real scheduled task from a test

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function memento(initial = {}) {
  const m = new Map(Object.entries(initial));
  return { get: (k, d) => (m.has(k) ? m.get(k) : d), update: async (k, v) => m.set(k, v), map: m };
}

function fakeVscode(settings, { folder, claudeActive = false, claudeInstalled = true } = {}) {
  const events = { writes: [], commands: new Map(), configListeners: [], provider: null, terminals: [], messages: [] };
  const section = (name) => ({
    get: (k, d) => {
      const v = settings[`${name}.${k}`];
      return v === undefined ? d : v;
    },
    inspect: (k) => ({ globalValue: settings[`${name}.${k}`] }),
    update: async (k, v) => {
      events.writes.push({ key: `${name}.${k}`, value: v === undefined ? undefined : JSON.parse(JSON.stringify(v)) });
      if (v === undefined) delete settings[`${name}.${k}`];
      else settings[`${name}.${k}`] = v;
      for (const l of events.configListeners) l({ affectsConfiguration: (s) => `${name}.${k}`.startsWith(s) });
    },
  });
  const uri = (p) => ({ fsPath: p, toString: () => p });
  const disposable = { dispose() {} };
  const claudeExt = { extensionPath: path.join(os.tmpdir(), 'no-claude-ext'), isActive: claudeActive };
  const vscode = {
    EventEmitter: class {
      event() {}
      fire() {}
      dispose() {}
    },
    ConfigurationTarget: { Global: 1 },
    StatusBarAlignment: { Right: 2 },
    QuickPickItemKind: { Separator: -1 },
    Uri: { file: uri, parse: uri, joinPath: (u, ...p) => uri(path.join(u.fsPath, ...p)) },
    ThemeIcon: class {},
    TreeItem: class {},
    env: { clipboard: { writeText: async () => {} }, openExternal: async () => true },
    extensions: { getExtension: (id) => (id === 'anthropic.claude-code' && claudeInstalled ? claudeExt : undefined), onDidChange: () => disposable },
    commands: {
      registerCommand: (id, fn) => {
        events.commands.set(id, fn);
        return disposable;
      },
      executeCommand: async () => undefined,
    },
    workspace: {
      workspaceFolders: folder ? [{ uri: uri(folder) }] : undefined,
      getConfiguration: section,
      onDidChangeConfiguration: (l) => {
        events.configListeners.push(l);
        return disposable;
      },
      onDidChangeWorkspaceFolders: () => disposable,
      fs: { delete: async () => {} },
    },
    window: {
      terminals: [],
      tabGroups: { all: [] },
      createOutputChannel: () => ({ info() {}, warn() {}, error() {}, dispose() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
      registerWebviewViewProvider: (_id, p) => {
        events.provider = p;
        return disposable;
      },
      registerTreeDataProvider: () => disposable,
      onDidChangeActiveTextEditor: () => disposable,
      onDidChangeWindowState: () => disposable,
      state: { focused: true },
      createTerminal: (opts) => {
        events.terminals.push(opts);
        return { show() {}, sendText() {} };
      },
      showInformationMessage: async (m) => {
        events.messages.push(m);
      },
      showWarningMessage: async (m) => { if (process.env.CA_DEBUG) console.log("WARN", m); },
      showErrorMessage: async () => undefined,
      setStatusBarMessage: (m) => { if (process.env.CA_DEBUG) console.log("BAR", m); return disposable; },
      showQuickPick: async () => undefined,
      showInputBox: async () => undefined,
    },
  };
  return { vscode, events };
}

// For the whole process, so work left over from a finished test can never reach the real home folder.
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-window-home-'));
process.env.HOME = sandbox;
process.env.USERPROFILE = sandbox;
process.env.LOCALAPPDATA = path.join(sandbox, 'AppData', 'Local');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-window-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH, LOCALAPPDATA: process.env.LOCALAPPDATA, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.env.PATH = path.join(root, 'empty-bin'); // no claude anywhere
  delete process.env.CLAUDE_CONFIG_DIR;
  const load = Module._load;
  const subs = [];
  t.after(() => {
    for (const s of subs) s && s.dispose && s.dispose();
    Module._load = load;
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // a locked leftover in Temp is harmless
    }
  });

  const dirs = { a: path.join(root, 'acc-a'), b: path.join(root, 'acc-b') };
  // Signed in, as Claude records it. The "claude" command is Node itself: `node auth status` only fails
  // (no such script), so nothing runs and the sign-in check falls back to these files.
  for (const [k, d] of Object.entries(dirs)) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: `${k}@example.com`, organizationName: k } }));
    fs.writeFileSync(path.join(d, '.credentials.json'), '{}');
  }
  const claudePath = process.execPath;
  const accounts = [
    { label: 'A', configDir: dirs.a },
    { label: 'B', configDir: dirs.b },
  ];

  /** Starts the extension as one VS Code window. globalState is shared by windows; workspaceState is per project. */
  function openWindow({ settings, globalState, workspaceState = memento(), folder, claudeActive, claudeInstalled, storage = 'storage' }) {
    delete process.env.CLAUDE_CONFIG_DIR; // a new window starts a new extension host
    const { vscode, events } = fakeVscode(settings, { folder, claudeActive, claudeInstalled });
    Module._load = function (request, ...rest) {
      return request === 'vscode' ? vscode : load.call(this, request, ...rest);
    };
    const extPath = path.join(__dirname, '..');
    for (const k of Object.keys(require.cache)) if (k.startsWith(extPath) && !k.includes(`${path.sep}test${path.sep}`)) delete require.cache[k];
    const ext = require('../extension');
    const terminalEnv = new Map();
    const context = {
      subscriptions: subs,
      extensionPath: extPath,
      extensionUri: { fsPath: extPath },
      globalStorageUri: { fsPath: path.join(root, storage) },
      extension: { packageJSON: require('../package.json') },
      globalState,
      workspaceState,
      environmentVariableCollection: { replace: (k, v) => terminalEnv.set(k, v), delete: (k) => terminalEnv.delete(k), get: (k) => terminalEnv.get(k) },
    };
    ext.activate(context);
    return { vscode, events, terminalEnv, workspaceState, close: () => subs.splice(0).forEach((s) => s && s.dispose && s.dispose()) };
  }
  const base = { 'claudeAccounts.claudePath': claudePath, 'claudeAccounts.liveUsage': false, 'claudeAccounts.autoRefresh': false };
  return { root, dirs, accounts, base, openWindow };
}

const accountIn = (list) => (Array.isArray(list) ? list.find((e) => e && e.name === 'CLAUDE_CONFIG_DIR') : undefined);

test('switching in one window keeps the account in that window and writes no account to user-wide settings', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  // As older versions left it: the account in user-wide settings, next to a variable the user set.
  const settings = {
    ...base,
    'claudeAccounts.accounts': accounts,
    'claudeAccounts.openChatsIn': 'claudeCode',
    'claudeAccounts.liveUsage': false,
    'claudeCode.environmentVariables': [
      { name: 'MY_VAR', value: '1' },
      { name: 'CLAUDE_CONFIG_DIR', value: dirs.a },
    ],
    'terminal.integrated.env.windows': { CLAUDE_CONFIG_DIR: dirs.a, OTHER: 'x' },
  };
  const globalState = memento();
  const w1 = openWindow({ settings, globalState, folder: path.join(os.tmpdir(), 'project-1') });
  await sleep(50);

  // Window 1 takes over the old shared account, and the shared settings lose it (the user's own values stay).
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a, 'the Claude extension in this window starts Claude on A');
  assert.equal(w1.terminalEnv.get('CLAUDE_CONFIG_DIR'), dirs.a, 'new terminals in this window use A');
  assert.deepEqual(settings['claudeCode.environmentVariables'], [{ name: 'MY_VAR', value: '1' }]);
  if (process.platform === 'win32') assert.deepEqual(settings['terminal.integrated.env.windows'], { OTHER: 'x' });

  // Switch window 1 to B.
  w1.events.writes.length = 0;
  await w1.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.b });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b);
  assert.equal(w1.terminalEnv.get('CLAUDE_CONFIG_DIR'), dirs.b);
  assert.equal(w1.workspaceState.get('windowAccount'), dirs.b, 'this project remembers B');
  for (const w of w1.events.writes) {
    assert.notEqual(w.key, 'terminal.integrated.env.windows', 'no user-wide terminal env written');
    assert.equal(accountIn(w.value), undefined, 'no account written to the user-wide Claude setting');
  }
  // The Claude extension is told (a marker added and removed), and the settings end as they were.
  assert.ok(w1.events.writes.some((w) => Array.isArray(w.value) && w.value.some((e) => e.name === 'CLAUDE_ACCOUNTS_NUDGE')));
  assert.deepEqual(settings['claudeCode.environmentVariables'], [{ name: 'MY_VAR', value: '1' }]);
  w1.close();

  // Window 2, another project: starts on the account used last (B), and can switch to A on its own.
  const w2 = openWindow({ settings, globalState, folder: path.join(os.tmpdir(), 'project-2') });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b, 'a new window starts on the account used last');
  await w2.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.a });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a);
  assert.equal(accountIn(settings['claudeCode.environmentVariables']), undefined);
  w2.close();

  // Project 1 opened again: it keeps its own account (B), even though A was used last elsewhere.
  const again = openWindow({ settings, globalState, workspaceState: w1.workspaceState, folder: path.join(os.tmpdir(), 'project-1') });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b, 'a project reopens on the account it used');
  again.close();
});

test('a chat opened in a new window opens there on the account it was opened with', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts };
  const folder = path.join(os.tmpdir(), 'project-3');
  // The window that asked used B; the account used last anywhere is A.
  const globalState = memento({
    activeDir: dirs.a,
    pendingOpen: { sessionId: 's1', newTab: false, folder: folder.replace(/\//g, '\\').toLowerCase(), configDir: dirs.b.replace(/\//g, '\\').toLowerCase(), at: Date.now() },
  });
  const w = openWindow({ settings, globalState, folder });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b, 'the new window uses the account the chat was opened with');
  w.close();
});

test('the Claude extension already running in a new window is told about the window account', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts, 'claudeCode.environmentVariables': [{ name: 'MY_VAR', value: '1' }] };
  const w = openWindow({ settings, globalState: memento({ activeDir: dirs.a }), claudeActive: true });
  for (let i = 0; i < 40 && w.events.writes.filter((x) => x.key === 'claudeCode.environmentVariables').length < 2; i += 1) await sleep(25);
  assert.ok(w.events.writes.some((x) => Array.isArray(x.value) && x.value.some((e) => e.name === 'CLAUDE_ACCOUNTS_NUDGE')), 'nudged');
  assert.deepEqual(settings['claudeCode.environmentVariables'], [{ name: 'MY_VAR', value: '1' }], 'settings end as they were');
  w.close();
});

test('a sign-in terminal for another account gets that account, not the window account', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts };
  const w = openWindow({ settings, globalState: memento({ activeDir: dirs.a }) });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a);
  await w.events.commands.get('claudeAccounts.signIn')({ accountKey: dirs.b });
  const term = w.events.terminals[w.events.terminals.length - 1];
  assert.equal(term.strictEnv, true, 'the window terminal environment (A) is not applied on top');
  assert.equal(term.env.CLAUDE_CONFIG_DIR, dirs.b);
  w.close();
});

test('a window whose account is removed elsewhere moves to the first account', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts };
  const w = openWindow({ settings, globalState: memento({ activeDir: dirs.b }) });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b);
  // Another window removes B (the settings are shared, so this window sees the change).
  await vscodeUpdate(w, 'claudeAccounts', 'accounts', [accounts[0]]);
  for (let i = 0; i < 40 && !w.events.messages.length; i += 1) await sleep(25);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a);
  assert.ok(w.events.messages.some((m) => /removed from the list/.test(m)), 'says why');
  w.close();
});

test('without the Claude extension (chat tab mode) a switch is per window too and writes no Claude settings', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts };
  const w = openWindow({ settings, globalState: memento({ activeDir: dirs.a }), claudeInstalled: false });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a);
  w.events.writes.length = 0;
  await w.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.b });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b, 'chat tabs in this window start Claude on B');
  assert.equal(w.terminalEnv.get('CLAUDE_CONFIG_DIR'), dirs.b);
  assert.deepEqual(w.events.writes.filter((x) => /^claudeCode\.|^terminal\./.test(x.key)), [], 'no shared settings written');
  w.close();
});

/** Writes a setting through the fake VS Code of a window (as another window would: the settings are shared). */
function vscodeUpdate(w, section, k, v) {
  return w.vscode.workspace.getConfiguration(section).update(k, v, 1);
}

test('two editors share one history file and one auto-start list, with what each had before', async (t) => {
  const { root, dirs, accounts, base, openWindow } = setup(t);
  const history = require('../history');
  const HOUR = 3600e3;
  const k = (d) => require('../lib').normalizeDir(d);
  const moved = path.join(root, 'old-a'); // where account A's login folder was before
  for (const d of [moved, dirs.a]) {
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u-1', organizationUuid: 'o-1', emailAddress: 'a@example.com' } }));
  }
  const write = (storage, dir, daysAgo) => {
    const s = history.emptyStore();
    const at = Date.now() - daysAgo * 24 * HOUR;
    history.record(s, k(dir), { fetchedAt: at, session: { percent: 30, resetsAt: new Date(at + HOUR).toISOString() }, weekly: { percent: 10, resetsAt: new Date(at + 48 * HOUR).toISOString() } });
    fs.mkdirSync(path.join(root, storage), { recursive: true });
    fs.writeFileSync(path.join(root, storage, 'usage-history.json'), JSON.stringify(s));
  };
  write('code', moved, 8);
  write('kiro', dirs.a, 1);
  const before = fs.readFileSync(path.join(root, 'code', 'usage-history.json'), 'utf8');
  const settings = () => ({ ...base, 'claudeAccounts.accounts': accounts });
  const start = Date.now() + 9 * HOUR;
  const state1 = memento();
  await state1.update('autoStarts', [{ key: k(dirs.a), start }]);
  openWindow({ settings: settings(), globalState: state1, storage: 'code' });
  openWindow({ settings: settings(), globalState: memento(), storage: 'kiro' });
  await new Promise((r) => setTimeout(r, 600));
  const data = path.join(root, 'home', '.claude-accounts', '.data');
  const stored = JSON.parse(fs.readFileSync(path.join(data, 'usage-history.json'), 'utf8'));
  assert.deepEqual(Object.keys(stored.accounts).sort(), [k(moved), k(dirs.a)].sort(), 'both editors are in the shared file');
  const shown = history.fold(stored, [k(dirs.a), k(dirs.b)]);
  assert.equal(Object.keys(shown.accounts[k(dirs.a)].windows).length, 2, 'the moved account shows its earlier week');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(data, 'state.json'), 'utf8')).autoStarts, [{ key: k(dirs.a), start }]);
  assert.equal(fs.readFileSync(path.join(root, 'code', 'usage-history.json'), 'utf8'), before, 'the older file is not changed');
});

test('a window keeps its account over a reload even if you never switched in it', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const settings = { ...base, 'claudeAccounts.accounts': accounts, 'claudeCode.environmentVariables': [{ name: 'CLAUDE_CONFIG_DIR', value: dirs.b }] };
  const globalState = memento();
  const workspaceState = memento();
  const one = openWindow({ settings, globalState, workspaceState, claudeInstalled: true });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b);
  await new Promise((r) => setTimeout(r, 100));
  one.close();
  openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState, workspaceState, claudeInstalled: true });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.b, 'not the default login');
  openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento(), workspaceState: memento() });
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a, 'nothing remembered: the first account of the list');
});

test('a project link whose target is gone is pointed at the shared home; folders are left alone', async (t) => {
  const { root, accounts, base, openWindow } = setup(t);
  const home = path.join(root, 'shared-home');
  const real = path.join(home, 'projects', 'D--work-x');
  fs.mkdirSync(real, { recursive: true });
  fs.mkdirSync(path.join(home, 'projects', 'D--own'), { recursive: true });
  const def = path.join(root, 'home', '.claude', 'projects');
  fs.mkdirSync(path.join(def, 'D--own'), { recursive: true });
  fs.writeFileSync(path.join(def, 'D--own', 'a.jsonl'), 'keep');
  const gone = path.join(root, 'moved-away');
  fs.mkdirSync(gone);
  fs.symlinkSync(gone, path.join(def, 'd--work-x'), 'junction');
  fs.rmdirSync(gone);
  openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.homeDir': home }, globalState: memento() });
  await new Promise((r) => setTimeout(r, 400));
  fs.writeFileSync(path.join(def, 'd--work-x', 'chat.jsonl'), 'saved');
  assert.equal(fs.readFileSync(path.join(real, 'chat.jsonl'), 'utf8'), 'saved');
  assert.equal(fs.readFileSync(path.join(def, 'D--own', 'a.jsonl'), 'utf8'), 'keep');
  assert.match(fs.readFileSync(path.join(home, 'commands', 'chrome.md'), 'utf8'), /bin\/chrome-link\.js/);
});

test('an account added in one editor appears in the other, and commands reach the default login', async (t) => {
  const { root, accounts, base, openWindow } = setup(t);
  const home = path.join(root, 'shared-home');
  fs.mkdirSync(path.join(home, 'commands'), { recursive: true });
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  const one = { ...base, 'claudeAccounts.accounts': [...accounts, { label: 'C', configDir: path.join(root, 'acc-c') }], 'claudeAccounts.homeDir': home };
  const two = { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.homeDir': home };
  openWindow({ settings: one, globalState: memento(), storage: 'code' });
  await new Promise((r) => setTimeout(r, 500));
  openWindow({ settings: two, globalState: memento(), storage: 'kiro' });
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(two['claudeAccounts.accounts'].map((a) => a.label), ['A', 'B', 'C']);
  assert.deepEqual(one['claudeAccounts.accounts'].map((a) => a.label), ['A', 'B', 'C']);
  assert.ok(fs.existsSync(path.join(root, 'home', '.claude', 'commands', 'chrome.md')));
});

test('every account is refreshed by itself while the panel shows, and not when autoRefresh is off', async (t) => {
  const { accounts, base, openWindow } = setup(t);
  const run = async (autoRefresh, focused = true) => {
    const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.autoRefresh': autoRefresh }, globalState: memento() });
    w.vscode.window.state = { focused };
    let shown;
    let last = {};
    const disposable = { dispose() {} };
    const provider = w.events.provider;
    provider.resolveWebviewView({
      visible: true,
      webview: { cspSource: '', asWebviewUri: (u) => u, postMessage: async (m) => { if (m.state) last = m.state; else if (m.type === 'state') last = m; return true; }, onDidReceiveMessage: () => disposable },
      onDidChangeVisibility: (f) => { shown = f; return disposable; },
      onDidDispose: () => disposable,
    });
    const until = async (ok, ms) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) { shown(); await new Promise((r) => setTimeout(r, 100)); } };
    await until(() => last.refreshedAllAt, autoRefresh && focused ? 20000 : 1500);
    w.close();
    return last;
  };
  const on = await run(true);
  assert.ok(on.refreshedAllAt > 0, 'asked for every account');
  const live = on.groups.flatMap((g) => g.accounts).map((a) => Boolean(a.live && a.live.checkedAt));
  assert.deepEqual(live, [true, true]);
  assert.equal((await run(false)).refreshedAllAt, 0);
  assert.equal((await run(true, false)).refreshedAllAt, 0);
});

test('a manual refresh of every account reports its progress and a summary, and Retry failed asks only the failed ones', async (t) => {
  const { accounts, base, openWindow } = setup(t);
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  let last = {};
  let onMessage;
  const seen = [];
  const disposable = { dispose() {} };
  w.events.provider.resolveWebviewView({
    visible: true,
    webview: { cspSource: '', asWebviewUri: (u) => u, postMessage: async (m) => { const st = m.state || (m.type === 'state' ? m : null); if (st) { last = st; if (st.refreshRun) seen.push(JSON.stringify(st.refreshRun)); } return true; }, onDidReceiveMessage: (f) => { onMessage = f; return disposable; } },
    onDidChangeVisibility: () => disposable,
    onDidDispose: () => disposable,
  });
  const until = async (ok, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) await sleep(50); };
  await until(() => last.groups && last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  assert.equal(last.refreshRun || null, null, 'no run, no marks');
  await onMessage({ type: 'refreshAll' });
  await until(() => last.refreshRun && last.refreshRun.finishedAt);
  const r = last.refreshRun;
  assert.equal(r.manual, true);
  assert.equal(r.total, 2);
  assert.equal(r.done, 2);
  assert.deepEqual(r.failed.map((f) => f.text), ['Could not start Claude', 'Could not start Claude'], 'the fake Claude is Node, which stops at once');
  assert.match(r.summary.text, /^0 of 2 refreshed\. (A and B|B and A) failed: could not start Claude$/);
  assert.equal(r.summary.retry.length, 2);
  assert.ok(seen.some((j) => JSON.parse(j).current.length > 0), 'a check in progress was shown');
  assert.ok(last.refreshedAllAt > 0);
  const failedKeys = r.summary.retry;
  const live = last.groups.flatMap((g) => g.accounts).map((a) => a.live.reason && a.live.reason.code);
  assert.deepEqual(live, ['start', 'start']);

  // Retry failed: only the keys sent are asked.
  const before = last.groups.flatMap((g) => g.accounts).find((a) => a.key === failedKeys[0]).live.checkedAt;
  last.refreshRun = null;
  await onMessage({ type: 'refreshAll', keys: [failedKeys[0]] });
  await until(() => last.refreshRun && last.refreshRun.finishedAt && last.refreshRun.total === 1);
  assert.equal(last.refreshRun.total, 1, 'one account in the retry run');
  assert.ok(last.groups.flatMap((g) => g.accounts).find((a) => a.key === failedKeys[0]).live.checkedAt >= before);
  w.close();
});

/** One window with its panel; `last` is the newest state, onMessage the panel's message handler. */
function openPanel(w) {
  const o = { last: {}, onMessage: null };
  const disposable = { dispose() {} };
  w.events.provider.resolveWebviewView({
    visible: true,
    webview: { cspSource: '', asWebviewUri: (u) => u, postMessage: async (m) => { const st = m.state || (m.type === 'state' ? m : null); if (st) o.last = st; return true; }, onDidReceiveMessage: (f) => { o.onMessage = f; return disposable; } },
    onDidChangeVisibility: () => disposable,
    onDidDispose: () => disposable,
  });
  o.until = async (ok, ms = 20000) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) await sleep(50); };
  o.account = (label) => o.last.groups.flatMap((g) => g.accounts).find((a) => a.label === label);
  return o;
}

test('a manual refresh never starts Claude for a login that needs renewing, and says so (idle, not asked)', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const cred = (expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } });
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), cred(Date.now() - 6 * 3600 * 1000)); // idle for hours
  fs.writeFileSync(path.join(dirs.b, '.credentials.json'), cred(Date.now() + 6 * 3600 * 1000));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  await p.onMessage({ type: 'refreshAll' });
  await p.until(() => p.last.refreshRun && p.last.refreshRun.finishedAt);
  const r = p.last.refreshRun;
  assert.deepEqual(r.notAsked.map((n) => [n.key.endsWith('acc-a'), n.why]), [[true, 'expired']], 'A was not asked');
  assert.match(r.summary.text, /^0 of 2 refreshed, 1 idle not asked\. B failed: could not start Claude$/);
  assert.deepEqual(r.summary.retry, [p.account('B').key], 'only B can be retried');
  assert.ok(!p.account('A').live.checkedAt, 'Claude was never started for A');
  assert.equal(p.account('A').live.idle, 'expired');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.a, '.credentials.json'), 'utf8')).claudeAiOauth.refreshToken, 'r');
  // A row's refresh button (single refresh) is guarded the same way.
  await p.onMessage({ type: 'refreshUsage', key: p.account('A').key });
  await sleep(300);
  assert.ok(!p.account('A').live.checkedAt, 'still never asked');
  // Retry failed on a login that has since gone idle: not asked either.
  fs.writeFileSync(path.join(dirs.b, '.credentials.json'), cred(Date.now() - 1000));
  const before = p.last.refreshedAllAt;
  p.last.refreshRun = null;
  await sleep(100);
  await p.onMessage({ type: 'refreshAll', keys: [p.account('B').key] });
  await p.until(() => p.last.refreshRun && p.last.refreshRun.finishedAt && p.last.refreshRun.total === 1);
  assert.deepEqual(p.last.refreshRun.notAsked.map((n) => n.why), ['expired']);
  assert.equal(p.last.refreshedAllAt, before, 'a keyed run is not "every account refreshed"');
  w.close();
});

test('Renew login is the one deliberate way to check an idle login, and waits after a wake or with no network', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 6 * 3600 * 1000 } }));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  const lib = require('../lib');
  const probe = lib.probeOnline;
  t.after(() => { lib.probeOnline = probe; });
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  const A = p.account('A').key;
  lib.probeOnline = async () => false;
  await p.onMessage({ type: 'renewLogin', key: A });
  await p.until(() => p.account('A').live.renewWait);
  assert.equal(p.account('A').live.renewWait, 'offline');
  assert.ok(!p.account('A').live.checkedAt, 'no network: Claude not started');
  lib.probeOnline = async () => true;
  await p.onMessage({ type: 'renewLogin', key: A });
  await p.until(() => p.account('A').live.checkedAt);
  assert.ok(p.account('A').live.checkedAt, 'asked once, on purpose');
  assert.ok(!p.account('A').live.idle);
  assert.ok(!p.account('A').live.renewWait);
  w.close();
});

test('a Stop is not undone by the next automatic run, and an automatic run waits while a manual one is on show', async (t) => {
  const { accounts, base, openWindow } = setup(t);
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.autoRefresh': true }, globalState: memento() });
  w.vscode.window.state = { focused: true };
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  await p.onMessage({ type: 'refreshAll' });
  await p.onMessage({ type: 'stopRefresh' }); // before the workers took anything: stops the rest at once
  await p.until(() => p.last.refreshRun && p.last.refreshRun.finishedAt);
  assert.equal(p.last.refreshRun.stopped, true);
  assert.equal(p.last.refreshedAllAt || 0, 0, 'a stopped run is not "every account refreshed"');
  await p.onMessage({ type: 'activity' }); // looking at the panel asks the automatic refresh
  await sleep(1200);
  assert.ok(p.last.refreshRun && p.last.refreshRun.manual, 'the stopped run is still on show, no automatic run replaced it');
  assert.equal(p.last.refreshedAllAt || 0, 0);
  w.close();
});

test('automatic checks skip a login whose token ran out and check a fresh one (the sign-outs of 2 and 3 Dec)', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const cred = (expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } });
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), cred(Date.now() - 6 * 3600 * 1000)); // idle for hours
  fs.writeFileSync(path.join(dirs.b, '.credentials.json'), cred(Date.now() + 6 * 3600 * 1000));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.autoRefresh': true }, globalState: memento() });
  w.vscode.window.state = { focused: true };
  let shown;
  let last = {};
  const disposable = { dispose() {} };
  w.events.provider.resolveWebviewView({
    visible: true,
    webview: { cspSource: '', asWebviewUri: (u) => u, postMessage: async (m) => { if (m.state) last = m.state; else if (m.type === 'state') last = m; return true; }, onDidReceiveMessage: () => disposable },
    onDidChangeVisibility: (f) => { shown = f; return disposable; },
    onDidDispose: () => disposable,
  });
  for (const end = Date.now() + 20000; Date.now() < end && !last.refreshedAllAt;) { shown(); await new Promise((r) => setTimeout(r, 100)); }
  w.close();
  const byLabel = Object.fromEntries(last.groups.flatMap((g) => g.accounts).map((a) => [a.label, a.live || {}]));
  assert.ok(last.refreshedAllAt > 0, 'the run over every account still finishes');
  assert.equal(byLabel.A.idle, 'expired', 'A is shown as idle');
  assert.ok(!byLabel.A.checkedAt, 'Claude was never started for A');
  assert.ok(byLabel.B.checkedAt, 'B was checked');
  assert.ok(!byLabel.B.idle);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.a, '.credentials.json'), 'utf8')).claudeAiOauth.refreshToken, 'r', 'A keeps its login');
});

test('a closed window links nothing into the home folder', async (t) => {
  const { root, accounts, base, openWindow } = setup(t);
  const home = path.join(root, 'shared-home');
  fs.mkdirSync(home, { recursive: true });
  const def = path.join(root, 'home', '.claude');
  fs.mkdirSync(def, { recursive: true });
  const settings = { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.homeDir': home };
  const w = openWindow({ settings, globalState: memento() });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(fs.lstatSync(path.join(def, 'commands')).isSymbolicLink(), 'linked while the window is open');
  w.close();
  fs.rmdirSync(path.join(def, 'commands')); // the link only
  await w.vscode.workspace.getConfiguration('claudeAccounts').update('accounts', accounts.slice(0, 1), 1);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(fs.existsSync(path.join(def, 'commands')), false);
});

test('clicking "In use" moves a chat tab that still runs on another account, and guesses nothing when unsure', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const folder = path.join(os.tmpdir(), 'project-in-use');
  const settings = { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.openChatsIn': 'claudeCode' };
  const w = openWindow({ settings, globalState: memento({ activeDir: dirs.a }), workspaceState: memento({ windowAccount: dirs.a }), folder });
  await sleep(50);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a);

  // An empty chat tab whose Claude process started on B before a switch. A short-lived child of this test
  // stands in for that live Claude, started by this window (the extension host is this test's process).
  const { spawn } = require('child_process');
  const lib = require('../lib'); // the same module the extension just loaded
  const kids = [];
  t.after(() => kids.forEach((k) => k.kill()));
  const fakeClaude = (sessionId) => {
    const k = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    kids.push(k);
    lib.processParents = async () => new Map(kids.map((c) => [c.pid, process.pid]));
    fs.mkdirSync(path.join(dirs.b, 'sessions'), { recursive: true });
    fs.writeFileSync(path.join(dirs.b, 'sessions', `${k.pid}.json`), JSON.stringify({ pid: k.pid, sessionId, cwd: folder, entrypoint: 'claude-vscode', status: 'idle' }));
    return k;
  };
  const first = fakeClaude('on-b');
  const panel = { viewType: 'mainThreadWebview-claudeVSCodePanel' };
  let tabs = [{ label: 'Claude Code', input: panel, group: { viewColumn: 2 } }];
  const closed = [];
  const opened = [];
  const warnings = [];
  w.vscode.window.tabGroups = { get all() { return [{ tabs }]; }, close: async (tab) => closed.push(tab.label) };
  w.vscode.window.showWarningMessage = async (m) => warnings.push(m);
  w.vscode.commands.executeCommand = async (id, ...args) => {
    if (id === 'claude-vscode.editor.open') opened.push(args);
  };

  await w.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.a });
  for (let i = 0; i < 50 && !opened.length; i += 1) await sleep(100);
  assert.deepEqual(closed, ['Claude Code'], 'the tab on B is closed');
  assert.deepEqual(opened, [[undefined, undefined, 2]], 'and reopened as a new chat in the same place, now on A');
  assert.equal(process.env.CLAUDE_CONFIG_DIR, dirs.a, 'the window still uses A');
  assert.deepEqual(warnings, []);

  // Two new-chat tabs and one chat on B: which tab is it? Nothing is closed; you are told.
  closed.length = 0;
  opened.length = 0;
  first.kill();
  fs.rmSync(path.join(dirs.b, 'sessions', `${first.pid}.json`));
  const second = fakeClaude('on-b-2');
  tabs = [{ label: 'Claude Code', input: panel, group: { viewColumn: 1 } }, { label: 'Claude Code', input: panel, group: { viewColumn: 2 } }];
  await sleep(10);
  await w.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.a });
  for (let i = 0; i < 50 && !warnings.length; i += 1) await sleep(100);
  assert.deepEqual(closed, []);
  assert.deepEqual(opened, []);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 chat in this window still runs on B/);

  // A chat started by another window (not ours) is never touched.
  warnings.length = 0;
  tabs = [{ label: 'Claude Code', input: panel, group: { viewColumn: 1 } }];
  lib.processParents = async () => new Map([[second.pid, 1]]);
  await w.events.commands.get('claudeAccounts.switch')({ accountKey: dirs.a });
  await sleep(500);
  assert.deepEqual(closed, []);
  assert.deepEqual(warnings, []);
  w.close();
});

test('the sign-in check never runs `claude auth status` for a login whose token ran out: that command renews it (Sam, 22 Dec)', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  const cred = (expiresAt) => JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } });
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), cred(Date.now() - 6 * 3600 * 1000)); // idle for hours
  fs.writeFileSync(path.join(dirs.b, '.credentials.json'), cred(Date.now() + 6 * 3600 * 1000));
  // extension.js and lib.js take execFile when they load, which openWindow does again
  const cp = require('child_process');
  const real = cp.execFile;
  const asked = [];
  cp.execFile = function (file, args, opts, ...rest) {
    if (Array.isArray(args) && args[0] === 'auth' && args[1] === 'status') asked.push((opts && opts.env && opts.env.CLAUDE_CONFIG_DIR) || '');
    return real.call(this, file, args, opts, ...rest);
  };
  t.after(() => {
    cp.execFile = real;
  });
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  for (const end = Date.now() + 10000; Date.now() < end && !asked.includes(dirs.b);) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));
  w.close();
  assert.ok(asked.includes(dirs.b), 'the fresh login is asked as before');
  assert.ok(!asked.includes(dirs.a), 'Claude is never started for the idle login');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.a, '.credentials.json'), 'utf8')).claudeAiOauth.refreshToken, 'r', 'A keeps its login');
});

test('Renew login pressed while a check runs is not dropped: it runs right after that check', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 6 * 3600 * 1000 } }));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  const lib = require('../lib');
  const probe = lib.probeOnline;
  t.after(() => { lib.probeOnline = probe; });
  lib.probeOnline = async () => true;
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  const A = p.account('A').key;
  const first = p.onMessage({ type: 'refreshUsage', key: A }); // in flight when Renew login is pressed
  await p.onMessage({ type: 'renewLogin', key: A });
  await first;
  await p.until(() => p.account('A').live.checkedAt);
  assert.ok(p.account('A').live.checkedAt, 'the renewal ran once the check had ended');
  w.close();
});

test('a window opened right after the PC woke holds a renewal back: the background runner beat is old', async (t) => {
  const { root, dirs, accounts, base, openWindow } = setup(t);
  const data = path.join(root, 'home', '.claude-accounts', '.data');
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'agent-beat'), String(Date.now() - 20 * 60 * 1000)); // the runner last ran 20 minutes ago
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 6 * 3600 * 1000 } }));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  const lib = require('../lib');
  const probe = lib.probeOnline;
  t.after(() => { lib.probeOnline = probe; });
  lib.probeOnline = async () => true;
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  await p.onMessage({ type: 'renewLogin', key: p.account('A').key });
  await p.until(() => p.account('A').live.renewWait);
  assert.equal(p.account('A').live.renewWait, 'waking');
  assert.ok(!p.account('A').live.checkedAt, 'Claude was not started');
  w.close();
});

test('a click checks a login only with more than 7 minutes left, for the time Claude takes to start', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  fs.writeFileSync(path.join(dirs.a, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() + 6 * 60 * 1000 } }));
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts }, globalState: memento() });
  const p = openPanel(w);
  await p.until(() => p.last.groups && p.last.groups.every((g) => g.accounts.every((a) => a.status === 'signedIn')));
  await p.onMessage({ type: 'refreshUsage', key: p.account('A').key });
  await p.until(() => p.account('A').live.idle);
  assert.equal(p.account('A').live.idle, 'expired', '6 minutes left: not asked');
  assert.ok(!p.account('A').live.checkedAt, 'Claude was not started');
  w.close();
});

test('sharing connectors by hand to a login that needs renewing waits after a wake or offline, and says to try again', async (t) => {
  const { dirs, accounts, base, openWindow } = setup(t);
  fs.writeFileSync(path.join(dirs.a, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: 'a@example.com' }, mcpServers: { demo: { type: 'stdio', command: 'demo-server' } } }));
  fs.writeFileSync(path.join(dirs.b, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: Date.now() - 6 * 3600 * 1000 } }));
  const cp = require('child_process');
  const real = cp.execFile;
  const started = [];
  cp.execFile = function (file, args, ...rest) {
    if (Array.isArray(args) && args[0] === 'mcp') started.push(args.join(' '));
    return real.call(this, file, args, ...rest);
  };
  t.after(() => {
    cp.execFile = real;
  });
  const w = openWindow({ settings: { ...base, 'claudeAccounts.accounts': accounts, 'claudeAccounts.shareConnectors': false }, globalState: memento() });
  const warnings = [];
  w.vscode.window.showWarningMessage = async (m) => warnings.push(m);
  const lib = require('../lib');
  const probe = lib.probeOnline;
  t.after(() => { lib.probeOnline = probe; });
  lib.probeOnline = async () => false;
  await sleep(300);
  await w.events.commands.get('claudeAccounts.shareConnectors')();
  assert.deepEqual(started, [], 'Claude was not started for B');
  assert.ok(warnings.some((m) => /Could not share demo: not started: the login needs renewing and Claude's sign-in server did not answer\. Try again in a few minutes/.test(m)), warnings.join('\n'));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dirs.b, '.credentials.json'), 'utf8')).claudeAiOauth.refreshToken, 'r');
  w.close();
});
