// Claude Accounts: all your Claude Code accounts in one panel, with live plan usage, chats, projects and model usage.
// Chats open in its own chat tab (or the Claude extension's view, by setting); switching accounts is one click and needs no reload.
const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const lib = require('./lib');
const live = require('./live');
const { buildState, folderPath: stateFolderPath } = require('./state');
const history = require('./history');
const attribution = require('./attribution');
const chat = require('./chat');

const VIEW_ID = 'claudeAccounts.panel';
const DEBOUNCE_MS = 250; // let Claude finish a write before re-reading
const TICK_MS = 60 * 1000; // safety net: re-attach watchers, re-read if an event was missed
const STATUS_MS = 5 * 60 * 1000; // sign-in status rarely changes
const PENDING_KEY = 'pendingOpen'; // a chat to open after a reload or in a new window
const PENDING_TTL = 3 * 60 * 1000;
const CLAUDE_OPEN = 'claude-vscode.editor.open';
const USAGE_URL = 'https://claude.ai/settings/usage';
const rating = require('./rating');
const autostart = require('./autostart');
const shared = require('./shared');
const chromeLink = require('./chrome-link');
const chromeHelper = require('./chrome-helper');
const browsers = require('./browsers');
const mcpStatus = require('./mcp-status');
const settingsSync = require('./sync');
const broker = require('./broker');
const oneCheck = require('./once');
const remind = require('./remind');
const orgs = require('./orgs');
const connectors = require('./connectors');
const projectContext = require('./context');
const phone = require('./phone');
const bgtask = require('./bgtask');
const refresh = require('./refresh');

const statusCache = new Map(); // account key -> claude auth status
const planCache = new Map(); // account key -> plan usage
const chatsCache = new Map(); // history key -> chats
const modelsCache = new Map(); // history key -> model usage
const folderCache = new Map(); // lower-case history name -> folder on disk (null = not found)
const liveInfo = new Map(); // account key -> { checking, checkedAt, error }
const accountIds = new Map(); // account key -> Claude account id (to know which account ran a chat)
const orgIds = new Map(); // account key -> organization id (Claude ties saved thinking to it)
let relayState = 'starting'; // on | off | foreign (another wrapper is set) | failed | starting

let ctx;
let view;
let statusBar;
let autoBar; // shows scheduled auto-starts
let simulation = null; // { key, at, until } while a test alert is on
let periodId = '7d';
let selectedKey = '';

// ---------- Accounts ----------

const cfg = () => vscode.workspace.getConfiguration('claudeAccounts');

const IS_WINDOWS = process.platform === 'win32';
const TRASH = IS_WINDOWS ? 'Recycle Bin' : 'Trash';
const TERMINAL_ENV = `env.${IS_WINDOWS ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux'}`;
// With nothing set up yet, the panel shows the default Claude login (~/.claude) as one account.
const DEFAULT_ACCOUNT = { label: 'Claude', configDir: '' };

/** Accounts as saved in settings (no implicit default). The list order is the order you use them in. */
function savedAccounts() {
  return (cfg().get('accounts') || []).filter((a) => a && a.label);
}

function accounts() {
  const list = savedAccounts();
  return (list.length ? list : [DEFAULT_ACCOUNT]).map((a) => ({ label: a.label, configDir: a.configDir || '', group: 'Accounts' }));
}

function groups() {
  return ['Accounts'];
}

/** Writes the account list; the implicit default account is kept when the first real one is added. */
const saveAccounts = (list) => cfg().update('accounts', list.map((a) => ({ label: a.label, configDir: a.configDir || '' })), vscode.ConfigurationTarget.Global);

// Optional shared home: when set, every account links its projects, memory, skills and rules to it.
// Off by default; each account then keeps its own Claude folder exactly as Claude made it.
const homeDir = () => String(cfg().get('homeDir') || '').trim();
const SHARED_DIRS = ['projects', 'skills', 'agents', 'commands', 'plugins', 'file-history'];
const SHARED_FILES = ['CLAUDE.md', 'settings.json'];

/** The Claude command: the setting, else `claude` on PATH, else the copy inside the Claude Code extension. */
let claudeCmd = null;
function claudeCommand() {
  const set = String(cfg().get('claudePath') || '').trim();
  if (set && set !== 'claude') return set;
  if (claudeCmd) return claudeCmd;
  const exe = IS_WINDOWS ? 'claude.exe' : 'claude';
  const onPath = (process.env.PATH || '').split(path.delimiter).some((d) => d && fs.existsSync(path.join(d, exe)));
  if (onPath) return (claudeCmd = 'claude');
  const ext = vscode.extensions.getExtension('anthropic.claude-code');
  const bundled = ext && path.join(ext.extensionPath, 'resources', 'native-binary', exe);
  claudeCmd = bundled && fs.existsSync(bundled) ? bundled : 'claude';
  return claudeCmd;
}

/**
 * A link whose target is gone (the shared home was moved) is pointed at the place it should have; chats
 * written through a dead link are lost. Only links are replaced, never folders or files. True when repaired.
 */
function repairLink(p, target, type) {
  try {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || !st.isSymbolicLink() || fs.existsSync(p) || !fs.existsSync(target)) return false;
    const was = fs.readlinkSync(p);
    if (type === 'file') fs.unlinkSync(p);
    else fs.rmdirSync(p); // the link itself; fails on a folder with anything in it
    fs.symlinkSync(target, p, type);
    log.info(`repaired ${p}: it pointed to ${was}, which is gone; now ${target}`);
    return true;
  } catch (e) {
    log.warn(`could not repair ${p}: ${e.message}`);
    return false;
  }
}

/**
 * Makes sure an account's folder uses the shared home: missing or empty folders become links to it.
 * Folders that already hold data are left alone and reported. Only when a shared home is set.
 */
function ensureAccountLinks(account) {
  const home = homeDir();
  if (!home || !account.configDir || !fs.existsSync(home)) return;
  try {
    fs.mkdirSync(account.configDir, { recursive: true });
  } catch (e) {
    log.warn(`${account.label}: ${account.configDir} cannot be used now: ${e.message}`); // for example a missing drive
    return;
  }
  for (const d of SHARED_DIRS) {
    const p = path.join(account.configDir, d);
    const target = path.join(home, d);
    try {
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (st && st.isSymbolicLink()) {
        if (!fs.existsSync(p)) fs.mkdirSync(target, { recursive: true });
        repairLink(p, target, 'junction');
        continue;
      }
      if (st && st.isDirectory()) {
        if (fs.readdirSync(p).length) {
          log.warn(`${account.label}: ${p} has its own data, so it is not linked to the shared home`);
          continue;
        }
        fs.rmdirSync(p);
      }
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, p, 'junction');
      log.info(`${account.label}: linked ${p} -> ${target}`);
    } catch (e) {
      log.warn(`${account.label}: could not link ${p}: ${e.message}`);
    }
  }
  for (const f of SHARED_FILES) {
    const p = path.join(account.configDir, f);
    const target = path.join(home, f);
    try {
      if (repairLink(p, target, 'file') || fs.lstatSync(p, { throwIfNoEntry: false }) || !fs.existsSync(target)) continue;
      fs.symlinkSync(target, p, 'file');
      log.info(`${account.label}: linked ${p} -> ${target}`);
    } catch (e) {
      log.warn(`${account.label}: could not link ${p}: ${e.message}`);
    }
  }
}

const key = (a) => lib.normalizeDir(a.configDir);
const histKey = (a) => lib.normalizeDir(lib.historyDir(a.configDir));
const ACTIVE_KEY = 'activeDir'; // globalState: the account used last in any window (where a new window starts)
const WINDOW_KEY = 'windowAccount'; // workspaceState: the account this project's window used last
const claudeExtDir = () => lib.activeDirFromEnvList(vscode.workspace.getConfiguration('claudeCode').get('environmentVariables'));
/** CLAUDE_CONFIG_DIR in the user-wide Claude extension setting, or null. All windows share it, so it is only read. */
const globalSettingDir = () => {
  const list = (vscode.workspace.getConfiguration('claudeCode').inspect('environmentVariables') || {}).globalValue;
  return Array.isArray(list) && list.some((e) => e && e.name === lib.ENV_KEY) ? lib.activeDirFromEnvList(list) : null;
};
let windowDir = null; // the login folder this window uses ('' = the default ~/.claude); set in activate
/** Login folder this window uses. Each VS Code window has its own, so two windows can use two accounts at once. */
const activeDir = () => (windowDir === null ? claudeExtDir() : windowDir);
const isActive = (a) => key(a) === lib.normalizeDir(activeDir());
const workspaceFolders = () => (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
const hasClaudeExtension = () => Boolean(vscode.extensions.getExtension('anthropic.claude-code'));
const signedOut = (a) => statusCache.has(key(a)) && !statusCache.get(key(a)).loggedIn;
const findAccount = (k) => accounts().find((a) => key(a) === lib.normalizeDir(k)) || null;
const oncePerHistory = () => [...new Map(accounts().map((a) => [histKey(a), a])).values()];

/** Accepts an account, { account }, { accountKey } (panel messages and right-click menus). */
function accountFrom(arg) {
  if (!arg) return null;
  if (arg.accountKey !== undefined) return findAccount(arg.accountKey);
  if (arg.account) return arg.account;
  if (arg.label !== undefined && arg.configDir !== undefined) return arg;
  return null;
}

function sessionFrom(arg, account) {
  if (!arg || !account) return null;
  if (arg.session) return arg.session;
  return (chatsCache.get(histKey(account)) || []).find((s) => s.id === arg.sessionId) || null;
}

// ---------- Panel ----------

function panelHtml(webview) {
  const media = vscode.Uri.joinPath(ctx.extensionUri, 'media');
  const css = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
  const js = webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
  const nonce = crypto.randomBytes(16).toString('base64');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Claude Accounts</title>
</head>
<body><script nonce="${nonce}" src="${js}"></script></body>
</html>`;
}

// ---------- Short project notes (CLAUDE.md) for every new chat ----------

/**
 * Writes a short CLAUDE.md draft for the open project and shows it for you to review and save. Claude Code
 * reads CLAUDE.md at the start of every chat in the folder, with any account, so a new chat per task starts with
 * the right context for a few hundred tokens. It only reads the project (one cheap run); it never overwrites.
 */
async function setupProjectContext() {
  const folder = workspaceFolders()[0];
  if (!folder) return vscode.window.showInformationMessage('Open the project folder first.');
  const file = path.join(folder, 'CLAUDE.md');
  if (fs.existsSync(file)) {
    const a = projectContext.assess(fs.readFileSync(file, 'utf8'));
    const verdict = a.long ? 'It is long: every chat pays for all of it. Shorten it to the essentials.' : 'That is a good size.';
    const pick = await vscode.window.showInformationMessage(`This project already has a CLAUDE.md (about ${a.tokens} tokens, ${a.lines} lines). ${verdict}`, 'Open It');
    if (pick) await vscode.window.showTextDocument(vscode.Uri.file(file));
    return undefined;
  }
  const account = accounts().find(isActive) || accounts()[0];
  if (!account || signedOut(account)) return vscode.window.showWarningMessage('Sign in to an account first.');
  const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Reading the project to write its notes' }, async () => {
    const env = { ...process.env };
    delete env[lib.ENV_KEY];
    delete env.CLAUDECODE;
    if (account.configDir) env[lib.ENV_KEY] = account.configDir;
    try {
      const out = await new Promise((resolve, reject) => {
        execFile(claudeCommand(), projectContext.args({ model: cfg().get('handoffModel', 'haiku') }), { cwd: folder, env, timeout: 240000, windowsHide: true, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => (err && !stdout ? reject(new Error((stderr || err.message || '').trim().split('\n')[0] || err.message)) : resolve(stdout)));
      });
      return projectContext.parse(out);
    } catch (e) {
      return { error: e.message };
    }
  });
  if (result.error) return vscode.window.showWarningMessage(`Could not write the project notes: ${result.error}`);
  // An unsaved CLAUDE.md in the project: you read it, fix the "Current focus" line, and save.
  const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file).with({ scheme: 'untitled' }));
  const editor = await vscode.window.showTextDocument(doc);
  await editor.edit((b) => b.insert(new vscode.Position(0, 0), result.text));
  return vscode.window.showInformationMessage(`Review these notes (about ${projectContext.estimateTokens(result.text)} tokens), fill in the current focus, and save. Claude reads them at the start of every chat here.`);
}

// ---------- Local connectors (MCP servers) shared by every account ----------

let sharing = false;
let sharedAt = 0;

const IDLE_NOT_CHECKED = 'not checked: the login is idle (its access token ran out). Use the account, or refresh it, then check again';

/**
 * Runs Claude's own command for one account, so Claude does the writing of its settings. opts.margin (work nobody
 * asked for): the login is looked at again once the account's lock is held, and Claude is not started when it is
 * that close to running out, as it would renew the login. Otherwise a login that needs renewing gets a patient run
 * (lib.runClaude): never killed while it may be renewing, not while an earlier one runs, and not right after a wake
 * or with no network (lib.renewalBlock).
 */
function claudeFor(account, args, opts = {}) {
  const env = { ...process.env };
  delete env[lib.ENV_KEY];
  if (account.configDir) env[lib.ENV_KEY] = account.configDir;
  const run = async ({ child, hold }) => {
    const state = lib.loginState(account.configDir);
    if (opts.margin && lib.autoCheckBlock(state, Date.now(), opts.margin)) throw new Error(IDLE_NOT_CHECKED);
    const patient = lib.autoCheckBlock(state, Date.now(), lib.BACKGROUND_MARGIN_MS) === 'expired';
    const pidFile = lib.patientFile(dataDir(), account.configDir);
    if (patient) {
      if (lib.patientRunning(pidFile)) throw new Error('not started: a renewal of this login started earlier is still running. Try again in a few minutes');
      const wait = lib.renewalBlock({ wokeAt: awake().wokeAt, online: await lib.probeOnline() });
      if (wait) throw new Error(`not started: the login needs renewing and ${wait === 'waking' ? 'the PC woke less than 3 minutes ago' : "Claude's sign-in server did not answer"}. Try again in a few minutes`);
    }
    return start(child, hold, patient, pidFile);
  };
  const start = (child, hold, patient, pidFile) => new Promise((resolve, reject) => {
    const proc = lib.runClaude(claudeCommand(), args, { env, cwd: opts.cwd, timeoutMs: opts.timeout || 60000, patient, pidFile: patient ? pidFile : '' }, (err, stdout, stderr) => {
      if (!opts.lenient) return err ? reject(new Error((stderr || err.message || '').trim().split('\n')[0] || err.message)) : resolve(stdout);
      try {
        return resolve(mcpStatus.lenient(err, stdout, stderr));
      } catch (x) {
        return reject(x);
      }
    });
    child(proc);
    if (patient) hold(proc.exited, 2 * lib.PATIENT_MS);
    return undefined;
  });
  return oneCheck.exclusive(account.configDir, 'settings', run);
}

/**
 * Makes every account's user-level MCP servers available in all accounts (additive only, see
 * connectors.js). Claude's own `mcp add-json` writes them; login tokens are never touched.
 * silent: automatic run (says nothing unless something was added or failed).
 */
async function shareConnectors({ silent = false } = {}) {
  if (sharing) return;
  const list = accounts().filter((a) => !signedOut(a));
  if (list.length < 2) {
    if (!silent) vscode.window.showInformationMessage('Add a second signed-in account to share connectors between accounts.');
    return;
  }
  sharing = true;
  try {
    const views = [];
    for (const a of list) {
      let json = null;
      try {
        json = JSON.parse(await fs.promises.readFile(lib.claudeJsonPath(a.configDir), 'utf8'));
      } catch {
        // no settings file yet: the account has no servers
      }
      views.push({ key: key(a), label: a.label, servers: connectors.serversOf(json) });
    }
    const handled = ctx.globalState.get('connectorsHandled') || {};
    const todo = connectors.plan(views, handled).filter((x) => connectors.validName(x.name));
    const added = [];
    const failed = [];
    for (const x of todo) {
      const target = findAccount(x.target);
      if (!target) continue;
      // `claude mcp add-json` renews a login whose access token ran out: the automatic run waits until it is fresh.
      if (silent && lib.autoCheckBlock(lib.loginState(target.configDir), Date.now(), lib.BACKGROUND_MARGIN_MS)) continue;
      try {
        await claudeFor(target, connectors.addArgs(x.name, x.config), silent ? { margin: lib.BACKGROUND_MARGIN_MS } : {});
        added.push(x);
        log.info(`connector "${x.name}" added to ${target.label} (from ${(findAccount(x.from) || { label: x.from }).label})`);
      } catch (e) {
        failed.push({ ...x, error: e.message });
        log.warn(`connector "${x.name}" not added to ${target.label}: ${e.message}`);
      }
    }
    // Remember what was offered (not failures, so they are tried again next time).
    await ctx.globalState.update('connectorsHandled', connectors.remember(handled, views, added));
    const names = [...new Set(added.map((x) => x.name))];
    if (added.length) vscode.window.showInformationMessage(`Shared ${names.length} connector${names.length === 1 ? '' : 's'} with your other accounts: ${names.join(', ')}. Any that need their own sign-in still need it once per account.`);
    else if (failed.length) {
      if (!silent) vscode.window.showWarningMessage(`Could not share ${failed[0].name}: ${failed[0].error}`);
    } else if (!silent) vscode.window.showInformationMessage('Every account already has the same connectors.');
  } finally {
    sharing = false;
    sharedAt = Date.now();
  }
}

/** Automatic run: when the setting is on, at most every 10 minutes. */
function autoShareConnectors() {
  if (!cfg().get('shareConnectors', true) || Date.now() - sharedAt < 10 * 60 * 1000) return;
  shareConnectors({ silent: true }).catch((e) => log.warn(`sharing connectors: ${e.message}`));
}

// ---------- Auto-start of a session window (one tiny message, then the schedule removes itself) ----------

let autoTimer;
let disposed = false;
// Auto-starts, unticked windows and reminders live in one file for all editors (see shared.js), so VS Code and
// Kiro show the same ticks and never send the same message twice.
const dataDir = () => shared.dataDir(homeDir());
const locksDir = () => path.join(dataDir(), 'locks');
let sharedFile = '';
let sharedValues;
function sharedState() {
  const file = path.join(dataDir(), 'state.json');
  if (file !== sharedFile) {
    sharedFile = file;
    sharedValues = shared.values(file);
  }
  return sharedValues;
}
/** Changes one shared value from what it is now (never from an old copy). */
function changeShared(k, change) {
  try {
    sharedState().set(k, change);
  } catch (e) {
    log.warn(`shared ${k} not saved: ${e.message}`);
  }
}
// The same account list and settings in every editor (see sync.js). Paths of this editor alone stay out.
const SYNCED = ['liveUsage', 'openChatsIn', 'autoRefresh', 'autoStartOnAlert', 'autoStartAll', 'autoStartInBackground', 'weeklyReminders', 'refreshSeconds', 'crossOrganizationChats', 'shareConnectors', 'handoffModel'];
let syncing = false;
let syncAgain = false;
let syncTimer;
/**
 * This editor's own settings, read from its file: another window may have written it a moment ago, and a file
 * that cannot be read must not look like "everything removed". Null: not now.
 */
function ownSettings() {
  const pick = (get) => ({ accounts: get('accounts'), values: Object.fromEntries(SYNCED.map((k) => [k, get(k)])) });
  const gs = path.dirname(ctx.globalStorageUri.fsPath);
  if (path.basename(gs).toLowerCase() !== 'globalstorage') return pick((k) => (cfg().inspect(k) || {}).globalValue);
  try {
    const all = settingsSync.parseSettings(fs.readFileSync(path.join(path.dirname(gs), 'settings.json'), 'utf8'));
    return pick((k) => all[`claudeAccounts.${k}`]);
  } catch {
    return null;
  }
}

/** Brings this editor and the others to the same account list and settings. */
async function syncSettings() {
  if (disposed) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  let lock;
  try {
    const editor = lib.normalizeDir(ctx.globalStorageUri.fsPath);
    const stored = () => sharedState().get('settings');
    const look = (local) => settingsSync.sync(stored(), editor, local, SYNCED);
    let local = ownSettings();
    if (!local || (!stored() && !(local.accounts || []).length)) return; // unreadable, or nothing set up yet
    let out = look(local);
    if (out.agreed && JSON.stringify(out.record) === JSON.stringify(stored())) return; // the usual case: no lock, no write
    // One window of this editor at a time, from reading its settings until they are written.
    const name = `sync-${require('crypto').createHash('sha1').update(editor).digest('hex').slice(0, 10)}`;
    lock = await broker.acquire(name, { dir: locksDir(), owner: 'settings', pollMs: 100, maxWaitMs: 8000 });
    for (let round = 0; round < 3 && !disposed; round += 1) {
      local = ownSettings();
      if (!local) return;
      sharedState().set('settings', (cur) => (out = settingsSync.sync(cur, editor, local, SYNCED)).record);
      if (out.agreed) return;
      if (JSON.stringify(settingsSync.plain(local.accounts)) !== JSON.stringify(out.accounts)) {
        await saveAccounts(out.accounts);
        log.info(`account list brought up to date with your other editor: ${out.accounts.map((a) => a.label).join(', ')}`);
      }
      for (const k of SYNCED) {
        if (JSON.stringify(local.values[k]) === JSON.stringify(out.values[k])) continue;
        await cfg().update(k, out.values[k], vscode.ConfigurationTarget.Global);
        log.info(`setting ${k} brought up to date with your other editor`);
      }
    }
    log.warn('settings could not be brought up to date with the other editor; tried again in a minute');
  } catch (e) {
    if (e.code !== 'BUSY') log.warn(`settings not synced: ${e.message}`);
  } finally {
    if (lock) lock.release();
    syncing = false;
    if (syncAgain && !disposed) {
      syncAgain = false;
      clearTimeout(syncTimer);
      syncTimer = setTimeout(syncSettings, 1000);
    }
  }
}

/** Once per editor: what older versions kept in this editor alone joins the shared file. */
function importEditorState() {
  if (ctx.globalState.get('sharedImported')) return;
  const starts = ctx.globalState.get('autoStarts') || [];
  const declined = ctx.globalState.get('autoStartsDeclined') || [];
  const reminders = ctx.globalState.get('reminders');
  try {
    // Unticked windows first, so a tick another editor still remembers does not undo them.
    if (declined.length) sharedState().set('autoStartsDeclined', (cur) => autostart.join(cur, declined));
    if (starts.length) sharedState().set('autoStarts', (cur) => autostart.join(cur, starts, declinedAuto(), Date.now()));
    if (reminders && !sharedState().get('reminders')) sharedState().set('reminders', (cur) => cur || reminders);
    ctx.globalState.update('sharedImported', true);
    if (starts.length) ctx.globalState.update('autoStarts', []); // moved, so an older window does not send them too
  } catch (e) {
    log.warn(`auto-starts of this editor not moved to the shared file yet: ${e.message}`);
  }
}
const autoList = () => autostart.normalize(sharedState().get('autoStarts') || []); // older builds could hold a window twice
const changeAuto = (change) => changeShared('autoStarts', (cur) => change(autostart.normalize(cur)));
const declinedAuto = () => sharedState().get('autoStartsDeclined') || [];
/** Remembers that you unticked (on = false) or ticked a window, so the alert's auto-fill respects it. */
const markAuto = (item, on) => changeShared('autoStartsDeclined', (cur) => autostart.decline(cur, item, on));

/**
 * When an account shows a weekly alert (not a test one), every window left before its reset is ticked for
 * auto-start, except ones you unticked. Turned off by claudeAccounts.autoStartOnAlert.
 */
function autoFillAlerts(info) {
  if (!cfg().get('autoStartOnAlert', true)) return;
  let changed = false;
  for (const a of accounts()) {
    const al = info.get(key(a)) && info.get(key(a)).alert;
    if (!al || al.simulated || !signedIn(a)) continue;
    const filled = (list) => autostart.fill(list, declinedAuto(), key(a), al.slots, Date.now(), { anchored: Boolean(al.inSession) });
    const r = filled(autoList());
    if (!r.added.length && !r.moved) continue;
    changeAuto((list) => filled(list).list);
    changed = true;
    if (r.added.length) log.info(`auto-start: ${r.added.length} window(s) of ${a.label} ticked for its weekly alert`);
    if (r.moved) log.info(`auto-start: ${r.moved} window(s) of ${a.label} moved to its running session's windows`);
  }
  if (changed) armAutoStarts();
}

// When each account last had an auto-start message sent, and whether it went through (shared by every window).
const triedAuto = () => sharedState().get('autoStartTried') || {};
const noteTried = (k, ok) => changeShared('autoStartTried', (cur) => ({ ...(cur || {}), [k]: { at: Date.now(), ok } }));

// Wake detection for renewals (lib.beat): the minute tick beats, and a gap of over 3 minutes means the PC slept. A
// window opened right after a boot or a wake has no earlier beat of its own: see seedWake.
let wake = null;
let activatedAt = 0;
const awake = () => (wake = lib.beat(wake || seedWake()));

/**
 * The first beat of this window: woken now when the background runner's heartbeat (agent.js, every 5 minutes while
 * the PC is on) is older than lib.RUNNER_WAKE_GAP_MS but not days old (a runner turned off), or the PC started
 * less than 3 minutes ago.
 */
function seedWake(now = Date.now()) {
  let beatAt = 0;
  try {
    beatAt = Number(fs.readFileSync(path.join(dataDir(), 'agent-beat'), 'utf8')) || 0;
  } catch {
    // no runner: the time since boot alone
  }
  const slept = beatAt > 0 && now - beatAt > lib.RUNNER_WAKE_GAP_MS && now - beatAt < 24 * 60 * 60 * 1000;
  return { beatAt: now, wokeAt: slept || os.uptime() * 1000 < lib.WAKE_SETTLE_MS ? now : 0 };
}

/**
 * Auto-start for every account (claudeAccounts.autoStartAll): each signed-in account always has its next
 * session window scheduled, so a new one starts as soon as the last one ends, or right away when none runs.
 */
function rollAutoStarts() {
  if (!cfg().get('autoStartAll', true)) return;
  const tried = triedAuto();
  const blocked = (a) => ['empty', 'busy'].includes(lib.autoCheckBlock(lib.loginState(a.configDir)));
  const list = accounts().filter((a) => signedIn(a) && !blocked(a)).map((a) => ({ key: key(a), plan: planCache.get(key(a)), tried: tried[key(a)] }));
  if (!list.length) return;
  const r = autostart.roll(autoList(), list, declinedAuto());
  if (!r.added.length) return;
  changeAuto((cur) => autostart.roll(cur, list, declinedAuto()).list);
  for (const x of r.added) log.info(`auto-start: next window of ${(findAccount(x.key) || { label: x.key }).label} set for ${new Date(x.start).toISOString()}`);
  armAutoStarts();
}
const clock = (ms) => new Date(Math.round(ms / 60000) * 60000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** A status bar entry that shows while any auto-start is set: the next time, with all of them in the hover. */
function updateAutoBar() {
  if (!autoBar) return;
  const list = autoList();
  if (!list.length) return autoBar.hide();
  const when = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  autoBar.text = `$(clock) ${clock(list[0].start)}${list.length > 1 ? ` +${list.length - 1}` : ''}`;
  autoBar.tooltip = ['Auto-start set (one tiny message starts the session window)', ...list.map((x) => `${(findAccount(x.key) || { label: 'Account' }).label}: ${when(x.start)}`), 'Click to see or cancel'].join('\n');
  autoBar.show();
}

async function manageAutoStarts() {
  const list = autoList();
  if (!list.length) return vscode.window.showInformationMessage('No auto-starts are set. Click a session window in the Usage section to add one.');
  const items = list.map((x) => ({
    label: `$(clock) ${(findAccount(x.key) || { label: 'Account' }).label}`,
    description: new Date(x.start).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }),
    detail: 'Pick to cancel this auto-start.',
    item: x,
  }));
  const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Scheduled auto-starts. Pick one to cancel it.' });
  if (!pick) return undefined;
  markAuto(pick.item, false);
  changeAuto((list) => autostart.remove(list, pick.item));
  armAutoStarts();
  post();
  return vscode.window.setStatusBarMessage('$(check) Auto-start cancelled.', 4000);
}

/** For testing: a real auto-start one minute from now for the selected account. */
async function testAutoStart() {
  const account = selectedAccount();
  if (!account) return undefined;
  const item = { key: key(account), start: Date.now() + 15 * 1000 };
  changeAuto((list) => autostart.add(list, item).list);
  armAutoStarts();
  post();
  return vscode.window.showInformationMessage(`Auto-start test set for ${account.label} in about a minute. If no session window is running then, one tiny message is sent. Watch the clock in the status bar.`);
}

/** For testing: shows a made-up weekly alert for the selected account for 15 minutes (or stops it). */
async function simulateAlert() {
  const account = selectedAccount();
  if (!account) return undefined;
  if (simulation) {
    simulation = null;
    post();
    return vscode.window.showInformationMessage('The test alert is off.');
  }
  simulation = { key: key(account), at: Date.now(), until: Date.now() + 15 * 60 * 1000 };
  post(); // draws the bell and card, and shows the notification
  return vscode.window.showInformationMessage(`Test alert on for ${account.label} for 15 minutes. Open the Claude Accounts panel to see the bell and the session windows. Run this command again to turn it off.`);
}

/** Wakes up at the next schedule (the one-minute tick is the safety net). */
function armAutoStarts() {
  clearTimeout(autoTimer);
  if (disposed) return;
  updateAutoBar();
  const next = autostart.next(autoList());
  if (next) autoTimer = setTimeout(() => runAutoStarts().catch((e) => log.warn(`auto-start: ${e.message}`)), Math.min(next.start + autostart.FIRE_DELAY_MS - Date.now() + 500, 2 ** 31 - 1));
}

async function runAutoStarts() {
  const list = autoList();
  for (const item of autostart.missed(list)) {
    const account = findAccount(item.key);
    // Not an account of this editor: left to the editor that lists it, for a day.
    if (!account && Date.now() - item.start < 24 * 60 * 60 * 1000) continue;
    changeAuto((cur) => autostart.remove(cur, item));
    if (!account || !autostart.claim(locksDir(), { key: `missed-${item.key}`, start: item.start })) continue;
    vscode.window.showInformationMessage(`The auto-start for ${account.label} at ${clock(item.start)} was skipped because ${signedOut(account) ? 'it is not signed in' : 'the PC was asleep or no editor was open for the whole window'}.`);
  }
  const { send, drop } = autostart.pickDue(list);
  // An older due one of the same account: one message starts one window, the latest one is sent.
  for (const item of drop) if (findAccount(item.key)) changeAuto((cur) => autostart.remove(cur, item));
  for (const item of send) {
    // Only a window that can send takes it: the account is listed here and known to be signed in. Otherwise
    // it stays for another window, or for the next minute (right after a start the sign-in is not read yet).
    const account = findAccount(item.key);
    if (!account || !signedIn(account)) continue;
    changeAuto((cur) => autostart.remove(cur, item)); // one-shot: gone whether it runs or not
    // Every open window of every editor runs this; only the first one to claim it sends the message.
    if (!autostart.claim(locksDir(), item)) {
      log.info('auto-start left to another window');
      continue;
    }
    const late = autostart.late(item);
    // Hours late: the saved usage may be old, and a session may have started elsewhere while the PC slept.
    if (late) await checkUsage(account, true).catch(() => {});
    const sentAt = await sendAutoStart(item, late);
    // The next ones of this account move to follow the window this message began (no change when on time).
    if (sentAt) changeAuto((cur) => autostart.reflow(cur, item.key, sentAt));
  }
  armAutoStarts();
  post();
}

/** Why an entry was dropped, for the background runner: without it, it would queue the same one again. */
const tellAgent = (k) => changeShared('agentPlans', (cur) => autostart.sharePlan(cur, k, planCache.get(k)));

/**
 * The tiny message: the cheapest model, no chat saved. Skipped when a window is already running.
 * Resolves to the time it was sent, or 0 when nothing was sent. late: due while the PC slept, sent on wake.
 */
function sendAutoStart(item, late = false) {
  const account = findAccount(item.key);
  if (!account) return Promise.resolve(0);
  const why = autostart.skipReason(planCache.get(item.key), signedIn(account), Date.now(), triedAuto()[item.key]);
  if (why) {
    vscode.window.setStatusBarMessage(`$(clock) Auto-start skipped for ${account.label}: ${why}.`, 8000);
    log.info(`auto-start skipped for ${account.label}: ${why}`);
    tellAgent(item.key);
    return Promise.resolve(0);
  }
  const env = { ...process.env };
  delete env[lib.ENV_KEY];
  if (account.configDir) env[lib.ENV_KEY] = account.configDir;
  // A login whose access token ran out is renewed by this message. Not right after a wake or with no network: a
  // renewal whose answer is lost uses up the single-use renewal key, and the next renewal is refused (signed out).
  // This editor starting counts as a wake here: right after a boot or a wake the network may still be connecting.
  const send = async (tools) => {
    const wait = lib.autoCheckBlock(lib.loginState(account.configDir), Date.now(), lib.BACKGROUND_MARGIN_MS) === 'expired' ? lib.renewalBlock({ wokeAt: Math.max(awake().wokeAt, activatedAt), online: await lib.probeOnline() }) : '';
    if (!wait) return message(tools);
    log.info(`auto-start for ${account.label} waits 10 minutes: its login needs renewing and ${wait === 'waking' ? 'the PC woke (or this editor started) less than 3 minutes ago' : "Claude's sign-in server did not answer"}`);
    changeShared('autoStartTried', (cur) => ({ ...(cur || {}), [item.key]: { at: Date.now(), ok: false, transient: true } })); // tried again in 10 minutes
    return 0;
  };
  const message = ({ child, hold }) => new Promise((resolve) => {
    const busy = autostart.skipReason(planCache.get(item.key), signedIn(account), Date.now(), triedAuto()[item.key]); // again: this may have waited
    if (busy) {
      log.info(`auto-start skipped for ${account.label}: ${busy}`);
      tellAgent(item.key);
      return resolve(0);
    }
    const before = lib.loginState(account.configDir);
    // A login that needs renewing is renewed by this message: Claude is then never killed (lib.runClaude, patient).
    const patient = lib.autoCheckBlock(before, Date.now(), lib.BACKGROUND_MARGIN_MS) === 'expired';
    const pidFile = lib.patientFile(dataDir(), account.configDir);
    if (patient && lib.patientRunning(pidFile)) {
      log.info(`auto-start for ${account.label} waits 10 minutes: a renewal of its login started earlier is still running`);
      changeShared('autoStartTried', (cur) => ({ ...(cur || {}), [item.key]: { at: Date.now(), ok: false, transient: true } }));
      return resolve(0);
    }
    const startedAt = Date.now();
    try {
      // At once, and written directly: if this fails, nothing is sent, as another window could send a second one.
      sharedState().set('autoStartTried', (cur) => ({ ...(cur || {}), [item.key]: { at: Date.now(), ok: true } }));
    } catch (e) {
      log.warn(`auto-start for ${account.label} not sent: the shared file is busy (${e.message})`);
      return resolve(0);
    }
    const proc = lib.runClaude(claudeCommand(), autostart.messageArgs(), { env, timeoutMs: 90000, patient, pidFile: patient ? pidFile : '' }, (error, stdout) => {
      noteSignOut(account, before, startedAt, 'scheduled auto-start', true);
      const err = error || autostart.answerError(stdout);
      if (err && err.patient) {
        // Still running, most likely renewing the login: left to finish. Whether a window began shows on the next try.
        log.warn(`auto-start for ${account.label}: ${err.message}; tried again in 10 minutes`);
        changeShared('autoStartTried', (cur) => ({ ...(cur || {}), [item.key]: { at: Date.now(), ok: false, transient: true } }));
        return resolve(0);
      }
      if (err) {
        log.warn(`auto-start for ${account.label} failed: ${err.message}`);
        noteTried(item.key, false);
        vscode.window.showWarningMessage(`The auto-start for ${account.label} could not run: ${err.message}`);
        return resolve(0);
      }
      if (late) {
        log.info(`auto-start sent late for ${account.label}: it was due at ${new Date(item.start).toISOString()}`);
        vscode.window.showInformationMessage(`The auto-start for ${account.label} was due at ${clock(item.start)} while the PC was asleep or no editor was open. It ran now instead, so a new 5-hour window began, and the next auto-starts of ${account.label} moved to follow it.`);
      } else {
        log.info(`auto-start sent for ${account.label}`);
        vscode.window.setStatusBarMessage(`$(check) Auto-start: the next 5-hour window of ${account.label} has begun.`, 10000);
      }
      const answeredAt = Date.now(); // the window began before this (Claude starts it on a 10-minute mark)
      noteTried(item.key, true);
      changeShared('autoStartSends', (cur) => autostart.addSend(cur, item.key, answeredAt)); // for the "others" split: a send leaves no transcript
      for (const d of autostart.CONFIRM_DELAYS_MS) setTimeout(() => checkUsage(account, true), d); // the new window appears after a short delay
      return resolve(answeredAt);
    });
    child(proc);
    if (patient) hold(proc.exited, 2 * lib.PATIENT_MS); // the account's lock stays until Claude has really ended
    return undefined;
  });
  return oneCheck.exclusive(account.configDir, 'auto-start', send, { maxWaitMs: autostart.GRACE_MS }).catch((e) => {
    log.warn(`auto-start for ${account.label} failed: ${e.message}`);
    noteTried(item.key, false);
    vscode.window.showWarningMessage(`The auto-start for ${account.label} could not run: ${e.message}`);
    return 0;
  });
}

// ---------- Auto-start while no editor is open (a Windows scheduled task) ----------

/** The Claude command as a full path when it can be found: the task runs without this editor's PATH and settings. */
function absoluteClaude() {
  const cmd = claudeCommand();
  if (path.isAbsolute(cmd)) return cmd;
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const p = dir && path.join(dir, `${cmd}.exe`);
    if (p && fs.existsSync(p)) return p;
  }
  return cmd;
}

let agentSig = '';
let agentStatusChecked = false;
let agentChain = Promise.resolve();
/**
 * Keeps the background runner (bgtask.js, agent.js) in step with the settings: on, it is registered and told which
 * Claude to run; off, it is removed. Does nothing again until the setting, the version, the Claude path, Node or the
 * data folder changes, so opening more windows does not re-register it. Runs in the background, one at a time.
 */
function syncAgent() {
  if (!IS_WINDOWS || disposed || process.env.CLAUDE_ACCOUNTS_NO_TASK || (vscode.ExtensionMode && ctx.extensionMode === vscode.ExtensionMode.Test)) return Promise.resolve();
  agentChain = agentChain.then(applyAgent).catch((e) => log.warn(`background auto-start: ${e.message}`));
  return agentChain;
}

async function applyAgent() {
  if (disposed) return;
  const enabled = Boolean(cfg().get('autoStartAll', true) && cfg().get('autoStartInBackground', true));
  const claudePath = absoluteClaude();
  const version = ctx.extension.packageJSON.version;
  const dir = dataDir();
  const node = enabled ? await bgtask.findNode() : null;
  const sig = JSON.stringify([enabled, claudePath, version, dir, node]);
  if (sig === agentSig) return;
  agentSig = sig;
  changeShared('agent', () => ({ claudePath, enabled })); // the runner reads this, so a newer Claude path reaches it without a new task
  if (sig === ctx.globalState.get('agentSig') && (!enabled || (node && fs.existsSync(node)))) {
    if (!enabled) return;
    if (agentStatusChecked) return;
    agentStatusChecked = true; // asked once per editor session
    if ((await bgtask.status()).installed) return;
  }
  const r = enabled ? await bgtask.install({ dataDir: dir, claudePath, version, wake: false, nodePath: node || undefined }) : await bgtask.uninstall({ dataDir: dir });
  if (r.ok) {
    ctx.globalState.update('agentSig', sig);
    log.info(enabled ? 'background auto-start: the scheduled task is set up' : 'background auto-start: the scheduled task is removed');
    if (enabled) tellAboutAgent();
    return;
  }
  log.warn(`background auto-start not set up: ${r.reason}`);
  if (r.reason === 'node not found' && !ctx.globalState.get('agentNodeWarned')) {
    ctx.globalState.update('agentNodeWarned', true);
    vscode.window.showWarningMessage('Auto-start can only run while no editor is open when Node.js is installed, and it was not found. Install Node.js (nodejs.org) and reload the window, or turn off claudeAccounts.autoStartInBackground.');
  }
}

/** Once: say that auto-start now also runs without an editor, and offer to turn that off. */
function tellAboutAgent() {
  if (ctx.globalState.get('agentInformed')) return;
  ctx.globalState.update('agentInformed', true);
  Promise.resolve(vscode.window.showInformationMessage('Auto-start now also runs when no editor is open (Windows scheduled task, every 5 minutes).', 'OK', 'Turn Off')).then(
    (choice) => (choice === 'Turn Off' ? cfg().update('autoStartInBackground', false, vscode.ConfigurationTarget.Global) : undefined),
    () => {}
  );
}

// ---------- Asking for a rating, gently ----------

const ratingState = () => ({ ...rating.empty(), ...(ctx.globalState.get('rating') || {}) });
const saveRating = (s) => ctx.globalState.update('rating', s);
const reviewUrl = () => {
  const p = ctx.extension.packageJSON;
  return `https://marketplace.visualstudio.com/items?itemName=${p.publisher}.${p.name}&ssr=false#review-details`;
};

/** Counts a moment where the extension helped, and (rarely) asks for a rating a few seconds after. */
function noteUse(event) {
  const first = ctx.globalState.get('rating');
  saveRating(rating.record(first || rating.empty(), event));
  setTimeout(() => maybeAskForRating().catch(() => {}), 6000);
}

async function maybeAskForRating() {
  const s = ratingState();
  if (!vscode.window.state.focused || !rating.shouldAsk(s)) return;
  await saveRating(rating.asked(s)); // counted when shown, so a crash or a close never causes a second ask
  const pick = await vscode.window.showInformationMessage(
    'Glad Claude Accounts is helping. A quick rating helps other developers find it, and takes a few seconds.',
    'Rate It',
    'Maybe Later',
    "Don't Ask Again"
  );
  if (pick === 'Rate It') return rateNow();
  await saveRating(rating.choose(ratingState(), pick === "Don't Ask Again" ? 'never' : 'later'));
  post();
}

async function rateNow() {
  await saveRating(rating.choose(ratingState(), 'rate'));
  await vscode.env.openExternal(vscode.Uri.parse(reviewUrl()));
  post();
}

function currentState() {
  const weekly = weeklyInfo();
  notifyWeeklyAlerts(weekly);
  autoFillAlerts(weekly);
  rollAutoStarts();
  return { ...currentStateBase(weekly), rate: rating.shouldHint(ratingState()), refreshRun: refreshRun && refreshRun.manual ? refreshRun.snapshot((k) => (findAccount(k) || {}).label || k) : null, refreshedAllAt, autoStarts: autoList().map(({ key: k, start }) => ({ key: k, start })) };
}

function currentStateBase(weekly) {
  return buildState({
    weekly,
    accounts: accounts(),
    groups: groups(),
    activeDir: activeDir(),
    selectedKey,
    period: periodId,
    workspaceFolders: workspaceFolders(),
    status: statusCache,
    plans: planCache,
    chats: chatsCache,
    models: modelsCache,
    folders: new Map([...folderCache].filter(([, v]) => v)),
    live: liveInfo,
    accountIds,
    splits: usageSplits(),
    relay: relayState,
  });
}

/** Per account: how much of each meter this PC used and how much others did (attribution.js), or null. */
function usageSplits() {
  const out = new Map();
  const now = Date.now();
  if (!activityReady) return out; // before the first scan every reply would look like someone else's
  const sends = sharedState().get('autoStartSends') || {}; // auto-start messages leave no transcript; read once, not per account
  for (const a of accounts()) {
    const k = key(a);
    const acc = usageHistory.accounts[k];
    const plan = planCache.get(k);
    if (!acc || !plan) continue;
    const mine = localActivity(k, sends);
    if (!mine) continue;
    const r = attribution.accountSplit(acc, plan, mine, now);
    if (r) out.set(k, r);
  }
  return out;
}

/** This PC's reply times for an account (transcripts plus auto-start messages), sorted; null while its id is unknown. */
function localActivity(k, sends) {
  const id = accountIds.get(k);
  if (!id) return null;
  const local = activityById[id] || [];
  const own = sends[k];
  return Array.isArray(own) && own.length ? [...local, ...own].sort((x, y) => x - y) : local;
}

/** What the History chart needs to colour who used each session and who raised the weekly line (attribution.chartSplit). */
function chartAttribution(k, slots, sends) {
  if (!activityReady) return null;
  const mine = localActivity(k, sends);
  const acc = usageHistory.accounts[k];
  if (!mine || !acc) return null;
  const now = Date.now();
  return attribution.chartSplit(acc, slots, mine, now, now - attribution.RETAIN_MS);
}

const activityFile = () => path.join(dataDir(), 'activity-cache.json'); // what the scanners remember, so a new window reads only what changed
const activityScanners = new Map(); // projects folder -> attribution.ActivityScanner (this PC's Claude Code replies)
let activityById = {}; // account id -> sorted reply times (one per minute) of the last 14 days, from every history folder
let activityStored = null; // the saved cache, until each scanner has taken its part
let activityScanning = false;
let activityReady = false; // the first scan is done
let activityAgain = false; // another pass was asked for while one ran
let activityScannedAt = 0;
let activitySavedAt = 0;
let activitySoonTimer;
const ACTIVITY_EVERY_MS = 90 * 1000;
const ACTIVITY_SAVE_MS = 60 * 1000;

function loadActivityCache() {
  try {
    const data = shared.readJson(activityFile());
    activityStored = data && data.version === 3 && shared.isObject(data.roots) ? data.roots : {};
  } catch {
    activityStored = {}; // damaged or busy: the files are read again
  }
}

function saveActivityCache(force) {
  const scanners = [...activityScanners.entries()];
  if (!scanners.some(([, sc]) => sc.dirty) || (!force && Date.now() - activitySavedAt < ACTIVITY_SAVE_MS)) return;
  activitySavedAt = Date.now();
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    shared.writeAtomic(activityFile(), { version: 3, roots: Object.fromEntries(scanners.map(([root, sc]) => [root, sc.dump()])) });
  } catch (e) {
    log.warn(`activity cache not saved: ${e.message}`);
  }
}

/** Reads this PC's Claude Code replies per account (cached per file, so a pass is a few stats), at most every 90 s unless forced. */
async function refreshActivity(force) {
  if (disposed) return;
  if (activityScanning) {
    if (force) activityAgain = true; // new usage arrived during a pass: one more after it
    return;
  }
  if (!force && Date.now() - activityScannedAt < ACTIVITY_EVERY_MS) return;
  activityScanning = true;
  activityScannedAt = Date.now();
  try {
    if (!activityStored) loadActivityCache();
    const maps = [];
    const done = new Set();
    for (const a of oncePerHistory()) {
      const root = lib.projectsPath(lib.historyDir(a.configDir));
      const rk = lib.normalizeDir(root);
      if (done.has(rk)) continue;
      done.add(rk);
      let scanner = activityScanners.get(rk);
      if (!scanner) {
        scanner = new attribution.ActivityScanner();
        if (activityStored[rk]) scanner.load(activityStored[rk]);
        activityScanners.set(rk, scanner);
      }
      maps.push(await scanner.scan(root, Date.now(), { cancelled: () => disposed }));
      if (disposed) return;
    }
    const next = attribution.mergeActivity(maps); // the same account id in two folders is one list
    const sig = (m) => Object.keys(m).sort().map((id) => `${id}:${m[id].length}:${m[id][m[id].length - 1]}`).join('|');
    const changed = sig(next) !== sig(activityById);
    activityById = next;
    if (!activityReady) {
      activityReady = true;
      post();
    }
    saveActivityCache(false);
    if (changed) post();
  } catch (e) {
    log.warn(`activity scan: ${e.message}`);
  } finally {
    activityScanning = false;
    if (activityAgain && !disposed) {
      activityAgain = false;
      setImmediate(() => refreshActivity(true));
    }
  }
}

/** A reply or a usage change just happened: look again shortly (once for a burst), so a fresh local reply is not shown as "others". */
function refreshActivitySoon() {
  if (disposed || activitySoonTimer) return;
  activitySoonTimer = setTimeout(() => {
    activitySoonTimer = undefined;
    refreshActivity(true);
  }, 2500);
}

// ---------- Usage resets ----------

let resetTimer;
const RESET_CONFIRM_MS = 60 * 1000;

/** A window whose reset time passed is back to 0%; one check a minute later confirms it with Claude. */
function handleResets() {
  let changed = false;
  for (const a of accounts()) {
    const k = key(a);
    const { plan, reset } = live.applyResets(planCache.get(k));
    if (!reset.length) continue;
    planCache.set(k, plan);
    changed = true;
    log.info(`${a.label}: ${reset.join(' and ')} usage reset`);
    if (signedIn(a)) setTimeout(() => checkUsage(a, true), RESET_CONFIRM_MS); // one request per reset; a timer, so never for an idle login
  }
  if (changed) post();
  armResetTimer();
}

/** Wakes up exactly when the next window resets, instead of waiting for the next minute. */
function armResetTimer() {
  clearTimeout(resetTimer);
  if (disposed) return;
  const at = live.nextReset([...planCache.values()]);
  if (!at) return;
  resetTimer = setTimeout(handleResets, Math.min(at - Date.now() + 500, 2 ** 31 - 1));
}

/** Keeps whichever numbers are newest: relay (per reply), Claude's saved copy, or a usage check. */
const recorded = new Set(); // reports already written to the history (the same saved copy is read every minute)
function offerPlan(k, candidate) {
  // Recorded as reported, before a passed reset turns it into 0%: the last numbers of a session are its use.
  if (candidate && candidate.fetchedAt && !recorded.has(`${k}|${candidate.fetchedAt}`)) {
    recorded.add(`${k}|${candidate.fetchedAt}`);
    history.record(usageHistory, k, candidate); // what the panel shows
    if (history.record(rawHistory, k, candidate)) {
      saveHistorySoon(); // what is stored
      refreshActivitySoon(); // the numbers moved: whose replies were they
    }
  }
  const next = live.choosePlan(planCache.get(k), candidate);
  if (next) planCache.set(k, next);
  handleResets(); // numbers can arrive with a reset time already passed; also re-arms the timer
}

// ---------- Usage history, weekly plan and "use it before it resets" alerts ----------

let rawHistory = history.emptyStore(); // as stored: every entry under the login folder it was recorded in
let usageHistory = history.emptyStore(); // as shown: moved accounts joined (history.fold)
let historySaveTimer;
// One file for every window of every editor (see shared.js). Older versions kept one per editor, each window
// overwriting the others, so weeks went missing; those files are read and joined, never changed.
const historyFile = () => path.join(dataDir(), 'usage-history.json');
const olderHistoryFiles = () => [path.join(ctx.globalStorageUri.fsPath, 'usage-history.json'), path.join(shared.dataDir(''), 'usage-history.json')].filter((f) => f !== historyFile());
let historyDirty = false;
let historyStamp = '';

const fileStamp = (file) => {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
};

/** What this window shows: the stored data, with moved accounts joined (history.fold). */
function adoptHistory(store) {
  rawHistory = store;
  usageHistory = history.fold(store, accounts().map(key));
}

/** First load: joins this editor's older file into the shared one. */
function loadUsageHistory() {
  const older = [];
  for (const f of olderHistoryFiles()) {
    try {
      older.push(shared.readJson(f));
    } catch (e) {
      log.warn(`older usage history not read (${f}): ${e.message}`);
    }
  }
  saveHistory(older);
  learnHistoryIds().catch((e) => log.warn(`usage history: ${e.message}`));
}

/** Adds what this window recorded (and any extra stores) to the shared file, and takes over what others added. */
function saveHistory(extra = []) {
  clearTimeout(historySaveTimer);
  try {
    const store = shared.update(historyFile(), history.isStore, (cur) => history.mergeStores([cur, ...extra, rawHistory]));
    historyDirty = false;
    historyStamp = fileStamp(historyFile());
    if (store) adoptHistory(store);
  } catch (e) {
    log.warn(`usage history not saved yet: ${e.message}`);
    // Not lost: kept in this window and tried again. Older files are read again at the next start.
    adoptHistory(history.mergeStores([...extra, rawHistory]));
    saveHistorySoon(15000);
  }
}

function saveHistorySoon(ms = 2000) {
  if (disposed) return;
  historyDirty = true;
  clearTimeout(historySaveTimer);
  historySaveTimer = setTimeout(() => saveHistory(), ms);
}

/** Another window or editor saved: take its data over. Returns true when something was read. */
function refreshHistory() {
  const stamp = fileStamp(historyFile());
  if (!stamp || stamp === historyStamp) return false;
  try {
    const store = shared.readJson(historyFile());
    if (!history.isStore(store)) return false;
    historyStamp = stamp;
    adoptHistory(history.mergeStores([store, rawHistory]));
    return true;
  } catch {
    return false; // busy or being replaced: the next look gets it
  }
}

/**
 * Remembers which Claude account each login folder belongs to, so an account keeps its weeks after its folder
 * was moved or renamed (the id and organization must both match).
 */
async function learnHistoryIds() {
  const ids = {};
  for (const dir of new Set([...Object.keys(rawHistory.accounts), ...accounts().map(key)])) {
    const [id, org] = [await lib.readAccountId(dir), await lib.readOrgId(dir)];
    if (id && org) ids[dir] = `${id}|${org}`;
  }
  if (disposed) return;
  rawHistory.ids = history.addIds({ ...rawHistory.ids }, ids);
  saveHistory();
  post();
}

/**
 * The /chrome command and the server it adds to accounts run from a copy in the shared data folder, so an
 * update of the extension never breaks them. The command file goes to the shared home (all accounts see it);
 * a chrome.md of your own is left alone.
 */
function installChromeCommand() {
  if (disposed) return;
  try {
    const bin = path.join(dataDir(), 'bin');
    fs.mkdirSync(bin, { recursive: true });
    const same = (f, text) => fs.existsSync(f) && fs.readFileSync(f, 'utf8') === text;
    for (const f of ['shared.js', 'broker.js', 'chrome-link.js']) {
      const text = fs.readFileSync(path.join(ctx.extensionPath, f), 'utf8');
      if (same(path.join(bin, f), text)) continue;
      const tmp = path.join(bin, `${f}.${process.pid}.tmp`);
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, path.join(bin, f));
    }
    chromeHelper.copyHelper(path.join(ctx.extensionPath, chromeHelper.FOLDER), path.join(dataDir(), chromeHelper.FOLDER));
    if (!homeDir() || !fs.existsSync(homeDir())) return;
    const file = path.join(homeDir(), 'commands', 'chrome.md');
    const text = chromeLink.commandFile(path.join(bin, 'chrome-link.js'));
    if (fs.existsSync(file) && (same(file, text) || !/chrome-link\.js/.test(fs.readFileSync(file, 'utf8')))) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    log.info('the /chrome command is ready in every account');
  } catch (e) {
    log.warn(`/chrome not installed: ${e.message}`);
  }
}

let sharedWatch;
let sharedWatchTimer;
/** Watches the shared folder, so a tick or new usage in one editor shows in the others at once. */
function watchShared() {
  try {
    if (sharedWatch) sharedWatch.close();
    fs.mkdirSync(dataDir(), { recursive: true });
    sharedWatch = fs.watch(dataDir(), (_e, name) => {
      if (name && name !== 'state.json' && name !== 'usage-history.json') return;
      clearTimeout(sharedWatchTimer);
      sharedWatchTimer = setTimeout(() => {
        syncSettings();
        refreshHistory();
        armAutoStarts();
        post();
      }, 400);
    });
    sharedWatch.on('error', () => {}); // the minute tick still refreshes
  } catch (e) {
    log.warn(`shared data folder not watched: ${e.message}`);
  }
}

/** Weekly plan for every account: this/last week's 5-hour slots, the learned session share and any alert. */
/** The account's real alert, or a made-up one while a test (Simulate Weekly Alert) is running for it. */
function alertFor(k, plan, share, pace) {
  if (simulation && Date.now() > simulation.until) simulation = null;
  if (simulation && simulation.key === k) {
    const demo = history.weeklyAlert(history.demoPlan(simulation.at), 0.12, Date.now(), { sessionsPerDay: 1.2, avgUse: 30, learned: true });
    if (demo) return { ...demo, simulated: true };
  }
  return history.weeklyAlert(plan, share, Date.now(), pace);
}

function weeklyInfo() {
  const info = new Map();
  const sends = sharedState().get('autoStartSends') || {};
  const pace = history.pattern(usageHistory); // your usual pace, learned across all accounts
  for (const a of accounts()) {
    const k = key(a);
    const plan = planCache.get(k);
    const share = history.learnedShare(usageHistory, k);
    const weeklyReset = plan && plan.weekly && plan.weekly.resetsAt;
    const series = history.series(usageHistory, k, Date.now() - 27 * 7 * 24 * 3600 * 1000);
    info.set(k, {
      series,
      attrib: chartAttribution(k, series.slots, sends), // { from, slots, rises } or null
      cycles: history.cycles(usageHistory, k, weeklyReset, 156), // every week kept (three years)
      weeklyReset: weeklyReset || null,
      summary: history.weekSummary(usageHistory, k, weeklyReset),
      share,
      perSession: Math.round((share || history.DEFAULT_SHARE) * 1000) / 10,
      alert: signedIn(a) ? alertFor(k, plan, share, pace) : null,
    });
  }
  return info;
}

/**
 * The weekly reminder as a VS Code notification, rarely (see remind.js): at most a reminder and one
 * final alert per account and week, never while you are using that account, never within hours of
 * another, and only from one window. The card in the panel always shows the advice anyway.
 */
function notifyWeeklyAlerts(info) {
  if (!cfg().get('weeklyReminders', true)) return;
  const state = sharedState().get('reminders') || remind.empty();
  for (const a of accounts()) {
    const alert = info.get(key(a)) && info.get(key(a)).alert;
    if (!alert) continue;
    const decide = (s) => remind.decide(s, key(a), alert, Date.now(), { focused: vscode.window.state.focused, inSession: Boolean(alert.inSession) });
    const d = decide(state);
    if (!d.notify) continue;
    changeShared('reminders', (cur) => decide(cur || remind.empty()).state); // from what is stored now, so another window's entry stays
    // Every open window gets here: only the first one to claim it shows the notification.
    const lock = { key: `notify-${key(a)}-${alert.level}${alert.simulated ? '-test' : ''}`, start: d.cycle };
    if (!alert.simulated && !autostart.claim(locksDir(), lock)) continue;
    const when = new Date(alert.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric' });
    const test = alert.simulated ? 'Test: ' : '';
    const msg = test + (alert.level === 'final'
      ? `${a.label} has ${alert.unused}% of this week's limit left and it resets ${when}. ${alert.maxReach < 100 ? `Even with every session used, only ${alert.maxReach}% can be reached.` : 'Use every remaining session to make the most of it.'}`
      : `${a.label} is on pace to use ${alert.projected}% of this week's limit. ${alert.unused}% is left until it resets ${when}.`);
    const show = alert.level === 'final' ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
    show(msg, 'Start Session', 'Mute Reminders').then(async (pick) => {
      if (pick === 'Start Session') return newSession(a);
      if (pick === 'Mute Reminders') {
        await cfg().update('weeklyReminders', false, vscode.ConfigurationTarget.Global);
        vscode.window.setStatusBarMessage('$(bell-slash) Weekly reminders are off. Turn them back on with the setting claudeAccounts.weeklyReminders.', 8000);
      }
      return undefined;
    });
    break; // one notification at a time
  }
}

// ---------- Per-reply usage through the relay ----------

const RELAY_SETTING = 'claudeProcessWrapper';
// Older versions used one copy per version (claude-relay-0.13.2.exe) and deleted the others, so two
// windows on different versions deleted each other's copy while Claude was starting it ("This
// application could not be started"). Now there is one fixed file that every version shares.
const OLD_RELAY_NAME = /^claude-relay-[\w.-]+\.exe$/i;
const relayPath = () => path.join(ctx.globalStorageUri.fsPath, 'claude-relay.exe');
const sameFile = (a, b) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
};

/**
 * Puts the bundled relay at its fixed path. A running copy can't be overwritten on Windows but can be
 * renamed, so a changed relay goes in by renaming the old file aside, never by deleting a file Claude
 * may be starting this very moment. Returns the path, or '' if it is not there.
 */
function installRelay() {
  const target = relayPath();
  const source = path.join(ctx.extensionPath, 'bin', 'claude-relay.exe');
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (!sameFile(source, target)) {
      const temp = `${target}.${process.pid}.new`;
      fs.copyFileSync(source, temp);
      if (fs.existsSync(target)) fs.renameSync(target, `${target}.${Date.now()}.old`);
      fs.renameSync(temp, target);
      log.info(`relay updated: ${target}`);
    }
  } catch (e) {
    log.warn(`relay not updated: ${e.message}`);
  }
  // Leftovers that nothing points at any more; a file still running just stays until next time.
  for (const f of safeReaddir(path.dirname(target))) {
    if (/\.old$|\.new$/i.test(f)) tryUnlink(path.join(path.dirname(target), f));
  }
  return fs.existsSync(target) ? target : '';
}

const safeReaddir = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
const tryUnlink = (file) => {
  try {
    fs.unlinkSync(file);
  } catch {
    // in use
  }
};

/** Our relay, at the fixed path or an older per-version copy in our storage. */
function isOurRelay(file) {
  if (!file) return false;
  const inStorage = lib.normalizeDir(path.dirname(file)) === lib.normalizeDir(ctx.globalStorageUri.fsPath);
  return inStorage && (path.basename(file).toLowerCase() === 'claude-relay.exe' || OLD_RELAY_NAME.test(path.basename(file)));
}

/**
 * Points the Claude extension at our relay (claudeCode.claudeProcessWrapper), so every chat reply's
 * usage reaches this panel. Windows only (the relay is a Windows program). Never replaces a wrapper
 * set by someone else; claudeAccounts.liveUsage = false removes ours.
 */
async function setupRelay() {
  const claudeCfg = vscode.workspace.getConfiguration('claudeCode');
  const current = claudeCfg.get(RELAY_SETTING) || '';
  const ours = isOurRelay(current);
  const wanted = cfg().get('liveUsage', true) && IS_WINDOWS;
  if (!hasClaudeExtension()) {
    // Running on its own: chat tabs report usage after every reply; terminals use the status line.
    syncStatusLines(wanted ? installRelay() : '');
    relayState = 'chatTab';
    return post();
  }
  if (!wanted) {
    syncStatusLines('');
    if (ours) await claudeCfg.update(RELAY_SETTING, undefined, vscode.ConfigurationTarget.Global);
    relayState = IS_WINDOWS ? 'off' : 'unsupported';
    return post();
  }
  if (current && !ours) {
    relayState = 'foreign';
    log.info(`live usage relay not set: claudeCode.${RELAY_SETTING} already points to ${current}`);
    syncStatusLines(installRelay());
    return post();
  }
  const target = installRelay();
  syncStatusLines(target);
  const ok =
    Boolean(target) &&
    (await new Promise((resolve) =>
      execFile(target, ['--relay-selftest'], { timeout: 8000, windowsHide: true }, (err, out) => resolve(!err && String(out).includes('claude-relay ok')))
    ));
  if (!ok) {
    relayState = 'failed';
    log.error('live usage relay failed its self-test; Claude starts without it');
    // Only drop the setting when the file is really gone; a busy moment must not undo it.
    if (ours && !fs.existsSync(current)) await claudeCfg.update(RELAY_SETTING, undefined, vscode.ConfigurationTarget.Global);
    return post();
  }
  if (lib.normalizeDir(current) !== lib.normalizeDir(target)) await claudeCfg.update(RELAY_SETTING, target, vscode.ConfigurationTarget.Global);
  relayState = 'on';
  log.info(`live usage relay on: ${target}`);
  if (!current) {
    // First time on: chats already open in Claude started without the relay.
    vscode.window
      .showInformationMessage('Live usage is on. Reload the window once so chats that are already open can report their usage.', 'Reload Window')
      .then((pick) => pick && vscode.commands.executeCommand('workbench.action.reloadWindow'));
  }
  // Per-version copies from older versions are left alone: a window still on an old version may be
  // starting one, and deleting it then is exactly what caused "This application could not be started".
  post();
}

/**
 * Terminal chats do not go through the relay, but Claude runs the status line command after every
 * reply with the current limits. Each account's settings.json gets our relay in status-line mode,
 * unless it already has a status line of its own. An empty `relay` removes ours again.
 */
function syncStatusLines(relay) {
  const on = Boolean(relay);
  const command = on ? `${relay.replace(/\\/g, '/')} --statusline` : ''; // forward slashes work in cmd and bash
  const done = new Set();
  for (const a of accounts()) {
    const file = path.join(a.configDir || path.join(os.homedir(), '.claude'), 'settings.json');
    let real = file;
    try {
      real = fs.realpathSync.native(file);
    } catch {
      // not there yet
    }
    if (done.has(real.toLowerCase())) continue; // accounts share one settings file
    done.add(real.toLowerCase());
    try {
      const settings = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8') || '{}') : {};
      const current = settings.statusLine && settings.statusLine.command;
      const ours = typeof current === 'string' && /claude-relay(-[\w.]+)?\.exe["']?\s+--statusline/i.test(current);
      if (on && (!current || (ours && current !== command))) settings.statusLine = { type: 'command', command, padding: 0 };
      else if (!on && ours) delete settings.statusLine;
      else continue;
      fs.mkdirSync(path.dirname(file), { recursive: true }); // a login folder Claude has not created yet
      fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`); // follows the link to the shared settings
      log.info(`${on ? 'set' : 'removed'} status line in ${real}`);
    } catch (e) {
      log.warn(`status line not set in ${file}: ${e.message}`);
    }
  }
}

/** With a shared home set, every account uses it; new accounts get linked as soon as they appear. */
function linkAllAccounts() {
  if (disposed || !homeDir()) return; // a closed window must not write links
  accounts().forEach(ensureAccountLinks);
  linkDefaultProjects();
}

/**
 * The Claude extension lists chats from the default folder (~/.claude/projects) until the Claude
 * program reports the account's own folder. So that every chat opens with any account, each project
 * in the shared home also gets a link there. Links hold no data. Skipped when that folder is itself a link.
 */
function linkDefaultProjects() {
  const home = path.join(homeDir(), 'projects');
  const defDir = path.join(os.homedir(), '.claude');
  const defProjects = path.join(defDir, 'projects');
  // The commands and agents of the shared home, for a chat on the default login; its own folders are left alone.
  for (const d of ['commands', 'agents']) {
    const p = path.join(defDir, d);
    const target = path.join(homeDir(), d);
    try {
      if (!fs.existsSync(defDir) || !fs.existsSync(target) || repairLink(p, target, 'junction') || fs.lstatSync(p, { throwIfNoEntry: false })) continue;
      fs.symlinkSync(target, p, 'junction');
      log.info(`linked ${p} -> ${target}`);
    } catch (e) {
      if (e.code !== 'EEXIST') log.warn(`could not link ${p}: ${e.message}`);
    }
  }
  try {
    if (!fs.existsSync(home) || !fs.existsSync(defProjects)) return;
    if (fs.lstatSync(defDir).isSymbolicLink() || fs.lstatSync(defProjects).isSymbolicLink()) return;
    const have = new Map(fs.readdirSync(defProjects).map((n) => [n.toLowerCase(), n]));
    for (const e of fs.readdirSync(home, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const there = have.get(e.name.toLowerCase());
      if (there) {
        repairLink(path.join(defProjects, there), path.join(home, e.name), 'junction');
        continue;
      }
      try {
        fs.symlinkSync(path.join(home, e.name), path.join(defProjects, e.name), 'junction');
        log.info(`linked ${path.join(defProjects, e.name)} -> shared home`);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err; // another window linked it at the same moment
      }
    }
  } catch (e) {
    log.warn(`could not link projects into ${defProjects}: ${e.message}`);
  }
}

/** Reads one relay file and applies it to every account using that login folder. */
function applyRelayFile(file) {
  const base = path.basename(file, '.json');
  const targets = accounts().filter((a) => live.liveKey(a.configDir) === base);
  if (!targets.length) return;
  let record;
  try {
    record = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return; // mid-replace; the next event reads it
  }
  for (const a of targets) offerPlan(key(a), live.planFromEvent(record, planCache.get(key(a))));
  post();
}

const relayTimers = new Map();
function watchRelayFiles() {
  const dir = live.liveDir();
  try {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (f.endsWith('.json')) applyRelayFile(path.join(dir, f));
    watch('relay', dir, {}, (file) => {
      if (!file.endsWith('.json')) return;
      clearTimeout(relayTimers.get(file));
      relayTimers.set(file, setTimeout(() => applyRelayFile(path.join(dir, file)), 30));
    });
  } catch (e) {
    log.warn(`cannot watch ${dir}: ${e.message}`);
  }
}

// ---------- Live plan usage ----------

const signedIn = (a) => Boolean((statusCache.get(key(a)) || {}).loggedIn);
const selectedAccount = () => findAccount(selectedKey) || accounts().find(isActive) || accounts()[0];

const notAsked = (why) => ({ ran: false, error: null, why }); // Claude was not started: a run counts it as not asked
const inflight = new Map(); // account key -> the check going on (a second asker waits for its answer)

/**
 * Asks Claude's usage server for the account's plan usage now. Only the refresh button (and one
 * confirmation after a reset) does this: the server is tightly rate limited, and live numbers arrive
 * through the relay after every reply anyway.
 *
 * No path, manual or automatic, starts Claude for a login that needs renewing (see lib.autoCheckBlock): starting
 * Claude renews it with a single-use key, and a renewal that is cut off or refused empties the login. Only
 * `opts.renew` (the explicit "Renew login" button) does, patiently (live.js PATIENT_MS).
 * Returns { ran, error, why }: why is set when Claude was not started (expired, empty, busy, gone).
 */
function checkUsage(account, automatic, opts = {}) {
  if (!account) return Promise.resolve(notAsked('gone'));
  const k = key(account);
  if (inflight.has(k)) return inflight.get(k);
  const p = checkUsageNow(account, automatic, opts).finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

async function checkUsageNow(account, automatic, { renew = false } = {}) {
  if (!signedIn(account)) return notAsked('gone');
  const k = key(account);
  const info = liveInfo.get(k) || { checking: false, checkedAt: 0, error: null };
  const before = lib.loginState(account.configDir);
  const margin = automatic ? lib.BACKGROUND_MARGIN_MS : lib.MANUAL_MARGIN_MS; // a check nobody asked for keeps further away
  const idle = lib.autoCheckBlock(before, Date.now(), margin);
  if (idle && !(renew && idle === 'expired')) {
    if (idle === 'busy') {
      // Claude is rewriting the login right now. A background check tries again on the next turn; a click says so.
      if (!automatic) {
        liveInfo.set(k, { ...info, idle, error: null });
        post();
      }
      return notAsked(idle);
    }
    if (info.idle !== idle) {
      log.info(`usage check for ${account.label} skipped: ${idle === 'expired' ? `idle login, access token ${before.expiresAt <= Date.now() ? 'ran' : 'runs'} out at ${new Date(before.expiresAt).toISOString()}` : 'the login holds no tokens'}`);
      // ended: the login reached its fixed end, so renewing cannot help: it needs a sign-in.
      liveInfo.set(k, { ...info, idle, error: null, renewWait: '', ended: lib.loginEnded(before) });
      if (idle === 'empty') load(account, new Set(['status'])).then(post, () => {}); // show it signed out
      post();
    } else if (!automatic) {
      post(); // the button that was clicked stops spinning
    }
    return notAsked(idle);
  }
  const startedAt = Date.now();
  const shown = (p) => ({ session: p && p.session ? p.session.percent : null, weekly: p && p.weekly ? p.weekly.percent : null });
  const was = shown(planCache.get(k));
  let error = null;
  let ranHere = false; // false when another window's fresh answer was used
  liveInfo.set(k, { ...info, checking: true, idle: '', renewWait: '' });
  post();
  try {
    const livePlan = await oneCheck.once({
      dir: dataDir(),
      configDir: account.configDir,
      kind: 'usage',
      maxAgeMs: USAGE_SHARE_MS,
      errorAgeMs: automatic ? AUTO_RETRY_MS : USAGE_SHARE_MS,
      keepError: (m) => !/^could not start Claude|^not checked:/.test(m),
      job: async (tools) => {
        // Waiting for the account's lock may have taken a while: the token may be about to run out by now.
        const late = lib.autoCheckBlock(lib.loginState(account.configDir), Date.now(), margin);
        if (late && !(renew && late === 'expired')) throw new Error(`not checked: the login became ${late === 'expired' ? 'idle' : late} while this check waited`);
        ranHere = true;
        const plan = live.planFromLive(await live.fetchUsageOnce(account.configDir, claudeCommand(), { ...tools, patient: renew }));
        if (!plan) throw new Error('Claude has no usage numbers right now');
        return plan;
      },
    });
    const saved = await lib.readPlanUsage(account.configDir);
    offerPlan(k, live.acceptLive(planCache.get(k), live.mergePlans(livePlan, saved, planCache.get(k), livePlan.fetchedAt), livePlan.fetchedAt));
    // What the answer changed, so the panel can say "up to date" or flash the meter that moved.
    const now = shown(planCache.get(k));
    liveInfo.set(k, { checking: false, checkedAt: Date.now(), error: null, result: { at: Date.now(), changed: ['session', 'weekly'].filter((m) => was[m] !== now[m]), manual: !automatic } });
  } catch (e) {
    if (/^not checked:/.test(e.message)) {
      const late = lib.autoCheckBlock(lib.loginState(account.configDir), Date.now(), margin);
      log.info(`usage check for ${account.label} skipped: ${e.message.replace(/^not checked: /, '')}`);
      liveInfo.set(k, { ...info, checking: false, idle: late, error: null, renewWait: '' });
      post();
      return notAsked(late || 'expired');
    }
    log.warn(`usage check for ${account.label} failed: ${e.message}`);
    error = e.message;
    liveInfo.set(k, { checking: false, checkedAt: Date.now(), error });
  }
  noteSignOut(account, before, startedAt, `${automatic ? 'automatic' : renew ? 'explicit renewal' : 'manual'} usage check`, ranHere);
  post();
  return { ran: true, error };
}

/**
 * The "Renew login" button: one deliberate check of an idle login, which makes Claude renew it. Not right after
 * a wake or with no network (a renewal whose answer is lost uses up the renewal key and signs the account out).
 */
const renewAfter = new Set(); // accounts whose Renew login was pressed while a check ran

async function renewLogin(account) {
  if (!account) return;
  const k = key(account);
  if (inflight.has(k)) {
    // A check is running (most likely an automatic one): the renewal follows it instead of being dropped.
    if (!renewAfter.has(k)) {
      renewAfter.add(k);
      inflight.get(k).catch(() => {}).then(() => {
        renewAfter.delete(k);
        if (!disposed) renewLogin(account).catch((e) => log.warn(`renew login for ${account.label}: ${e.message}`));
      });
    }
    return;
  }
  const wait = lib.renewalBlock({ wokeAt: awake().wokeAt, online: await lib.probeOnline() });
  if (wait) {
    liveInfo.set(k, { ...(liveInfo.get(k) || {}), checking: false, idle: 'expired', renewWait: wait });
    post();
    return;
  }
  await checkUsage(account, false, { renew: true });
}

/**
 * If the login lost its tokens while something we started ran (a usage check, an auto-start), says so in
 * the log with what is known (when the token ran out, when it started, whether this window started Claude),
 * so the next case shows its cause, and re-reads the sign-in so the panel shows the account as signed out.
 */
function noteSignOut(account, before, startedAt, what, ranHere) {
  const after = lib.loginState(account.configDir);
  if (!before || before.unreadable || !before.hasTokens || !after || after.unreadable || after.hasTokens) return;
  const ran = before.expiresAt ? `access token ${before.expiresAt <= startedAt ? 'had run out' : 'was due to run out'} at ${new Date(before.expiresAt).toISOString()}` : 'no expiry recorded';
  const who = ranHere ? "this window's Claude (pid " + process.pid + " extension host) most likely had its renewal refused, and Claude empties the login then" : 'this window did not start Claude for it (another window or chat did, or the user signed out)';
  // Claude marks a login that reached its fixed end; any other refusal means the renewal key was no longer valid.
  const cause = after.ended === 'time_limit'
    ? 'the login reached its end date, fixed when it was signed in (no renewal can move it), so it must be signed in again'
    : `the server refused the renewal key${before.endsAt ? ` (the login would have ended ${new Date(before.endsAt).toISOString()})` : ''}: it was used up by a renewal whose answer was lost, or the login was revoked (signed out of all devices, password changed)`;
  log.warn(`${account.label} lost its login during a ${what} started ${new Date(startedAt).toISOString()}: ${ran}; ${who}; ${cause}.`);
  load(account, new Set(['status'])).then(post, () => {});
}

/**
 * A login ends for good at a date fixed when it was signed in (Claude's refreshTokenExpiresAt): past it nothing
 * can renew it. Warns once a day per account (one window of one editor, see autostart.claim) from 5 days before,
 * so a friend's account can be signed in again at a time that suits its owner instead of failing unannounced.
 * Once that date has passed it says, once, that the login has ended.
 */
function warnEndingLogins() {
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  for (const a of accounts()) {
    const state = lib.loginState(a.configDir);
    if (state && state.hasTokens && state.endsAt && lib.loginEnded(state)) {
      if (!autostart.claim(locksDir(), { key: `login-ended-${key(a)}`, start: state.endsAt })) continue;
      log.warn(`${a.label}: the login ended on ${new Date(state.endsAt).toISOString()} (fixed at sign-in): only a sign-in helps`);
      vscode.window.showWarningMessage(`The login of ${a.label} has ended, as a Claude login lasts a fixed time from sign-in. Sign it in again when its owner can send the code.`, 'Sign In').then((c) => c && signIn(a), () => {});
      continue;
    }
    const days = lib.loginEndsSoon(state);
    if (days === null || !autostart.claim(locksDir(), { key: `login-end-${key(a)}`, start: day.getTime() })) continue;
    const when = new Date(state.endsAt).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
    const left = days === 1 ? 'within a day' : `in ${days} days`;
    log.warn(`${a.label}: the login ends for good on ${new Date(state.endsAt).toISOString()} (fixed at sign-in, no renewal moves it)`);
    vscode.window
      .showWarningMessage(`${a.label} will be signed out ${left} (${when}). A Claude login lasts a fixed time from sign-in: sign it in again before then, when its owner can send the code.`, 'Sign In')
      .then((c) => c && signIn(a), () => {});
  }
}

const USAGE_SHARE_MS = 10 * 1000; // an answer another window got this recently is used as it is
const AUTO_RETRY_MS = 5 * 60 * 1000; // after a failed check, wait this long
const AUTO_FRESH_MS = 10 * 1000; // numbers a reply just updated need no check

/** Seconds between automatic checks (setting claudeAccounts.refreshSeconds, 15 to 600, default 30). */
const refreshMs = () => Math.min(600, Math.max(15, Number(cfg().get('refreshSeconds', 30)) || 30)) * 1000;

/**
 * Keeps the numbers fresh without a click: while the panel is showing and the window is focused, asks
 * Claude for the account's usage every refreshSeconds (30 by default), unless a reply just updated it.
 * "soon" is for moments the user just looked (picking an account, coming back to the window): it uses
 * the shorter of the interval and 15 seconds. A failed check waits 5 minutes.
 */
function autoRefresh(account, soon) {
  if (!account || !mayAutoRefresh() || !signedIn(account)) return;
  const k = key(account);
  const info = liveInfo.get(k) || {};
  const plan = planCache.get(k);
  if (Date.now() - ((plan && plan.fetchedAt) || 0) < AUTO_FRESH_MS) return; // a reply just updated it
  const wait = info.error ? AUTO_RETRY_MS : soon ? Math.min(refreshMs(), 15000) : refreshMs();
  if (Date.now() - (info.checkedAt || 0) < wait) return;
  checkUsage(account, true);
}

/** Every signed-in account, the shown one first. */
const refreshable = () => [...new Map([selectedAccount(), ...accounts()].filter((a) => a && signedIn(a)).map((a) => [key(a), a])).values()];

let refreshRun = null; // refresh.Run going on now, or a manual one that just ended (its marks and summary show a few seconds)
let noAutoRunBefore = 0; // no automatic run over every account before this time (after a Stop)
let refreshedAllAt = 0; // when this window last finished asking for every account (what the header shows)
const running = () => Boolean(refreshRun && !refreshRun.finishedAt);

/** The accounts to ask, in the order to ask them: refresh.order with what this window knows. */
function planRun(list, freshMs) {
  const used = accounts().find(isActive);
  return refresh.order(list.map((a) => ({ key: key(a) })), {
    selected: selectedAccount() ? key(selectedAccount()) : '',
    active: used ? key(used) : '',
    info: (k) => ({ ...(liveInfo.get(k) || {}), fetchedAt: (planCache.get(k) || {}).fetchedAt || 0 }),
    freshMs,
  });
}

/** One worker: asks the next account of the run until none is left. Reads run.manual each time, so a takeover applies at once. */
async function work(run) {
  for (;;) {
    if (disposed || (!run.manual && !mayAutoRefresh())) {
      run.cutShort = true;
      return;
    }
    const k = run.next();
    if (!k) return;
    const a = findAccount(k);
    post();
    const r = a ? await checkUsage(a, !run.manual).catch((e) => ({ ran: true, error: e.message })) : notAsked('gone');
    if (r.ran) run.settle(k, r.error);
    else run.skip(k, r.why); // an idle login or one being rewritten: Claude was not started, so it is not "refreshed"
    post();
  }
}

function startWorkers(run, n) {
  for (let i = 0; i < n; i += 1) {
    run.active += 1;
    work(run).catch((e) => log.warn(`refresh: ${e.message}`)).finally(() => {
      run.active -= 1;
      if (!run.active) endRun(run);
    });
  }
}

function endRun(run) {
  run.finishedAt = Date.now();
  if (disposed) return;
  if (!run.manual) {
    if (!run.cutShort) refreshedAllAt = run.finishedAt;
    if (refreshRun === run) refreshRun = null; // an automatic run leaves no marks
    post();
    return;
  }
  if (!run.stopped && !run.partial) refreshedAllAt = run.finishedAt; // only a whole run says "every account"
  const text = run.summary((k) => (findAccount(k) || {}).label || k);
  vscode.window.setStatusBarMessage(`${run.failed.size || run.notAsked.size || run.stopped ? '$(warning)' : '$(check)'} ${text}.`, 8000);
  const timer = setTimeout(() => {
    if (refreshRun === run && !disposed) {
      refreshRun = null;
      post();
    }
  }, refresh.SHOW_MS + 300);
  timer.unref();
  post();
}

/**
 * Refresh Everything: the usage of every signed-in account (or just `keys`), two at a time (each check starts
 * Claude once). Shown account and the one in use first, then the oldest numbers; accounts checked in the last
 * 15 s are not asked again. A click while an automatic run is going takes it over at once.
 */
function refreshAllUsage(keys) {
  if (running() && refreshRun.manual) return; // going; the header button now stops it
  const list = refreshable().filter((a) => !keys || keys.includes(key(a)));
  if (!list.length) return;
  const partial = Boolean(keys);
  if (running()) {
    // What the automatic run did stays its own; the manual run asks the rest (and counts the check in flight).
    const mine = new Set([...refreshRun.settledKeys(), ...refreshRun.current]);
    const { items, skipped } = planRun(list.filter((a) => !mine.has(key(a))), partial ? 0 : refresh.FRESH_MS);
    refreshRun.takeOver({ items, skipped, partial });
    startWorkers(refreshRun, Math.max(0, 2 - refreshRun.active)); // the automatic run has one worker going
  } else {
    const { items, skipped } = planRun(list, partial ? 0 : refresh.FRESH_MS);
    refreshRun = new refresh.Run({ manual: true, items, skipped, partial });
    startWorkers(refreshRun, 2);
  }
  vscode.window.setStatusBarMessage(`$(sync~spin) Refreshing the usage of ${refreshRun.total} account${refreshRun.total === 1 ? '' : 's'}...`, 8000);
  post();
}

/** Stops the rest of a manual run; checks already asked finish. */
function stopRefreshing() {
  if (!running() || !refreshRun.manual) return;
  refreshRun.stop();
  noAutoRunBefore = Date.now() + ALL_REFRESH_MS; // a stop is not undone by the next automatic run
  post();
}

const ALL_REFRESH_MS = 5 * 60 * 1000; // every account by itself; each check starts Claude, and its server is rate limited
const ALL_SKIP_MS = 60 * 1000; // an account asked this recently needs no check
const mayAutoRefresh = () => Boolean(cfg().get('autoRefresh', true) && view && view.visible && vscode.window.state.focused);

/** Keeps every account fresh without a click, one at a time, on the same conditions as the shown account. */
function autoRefreshAll() {
  if (refreshRun || Date.now() < noAutoRunBefore || !mayAutoRefresh()) return; // refreshRun: going, or a manual run still on show
  if (Date.now() - refreshedAllAt < Math.max(ALL_REFRESH_MS, refreshMs())) return;
  if (!accounts().every((a) => statusCache.has(key(a)))) return; // right after a start: not known yet who is signed in
  const queue = refreshable();
  if (!queue.length) return;
  const due = queue.filter((a) => {
    const info = liveInfo.get(key(a)) || {};
    return Date.now() - (info.checkedAt || 0) >= (info.error ? AUTO_RETRY_MS : ALL_SKIP_MS);
  });
  refreshRun = new refresh.Run({ manual: false, items: planRun(due, 0).items });
  startWorkers(refreshRun, 1); // with nobody due the worker ends at once and the run is over
  post();
}

/** The account the panel shows and the one in use (the status bar shows it): both stay fresh. */
function autoRefreshVisible(soon) {
  const shown = selectedAccount();
  autoRefresh(shown, soon);
  const used = accounts().find(isActive);
  if (used && used !== shown) autoRefresh(used, soon);
  autoRefreshAll();
}

/** Finds where each chat's folder is now (it may have moved since the chat started). Once per folder. */
async function resolveFolders(chats) {
  let found = false;
  for (const s of chats) {
    const k = String(s.projectKey).toLowerCase();
    if (folderCache.has(k)) continue;
    folderCache.set(k, null); // mark as in progress so it is looked up once
    const dir = await lib.resolveProjectDir(s.projectKey, [s.cwd, ...workspaceFolders()]).catch(() => null);
    folderCache.set(k, dir || null);
    if (dir) found = true;
  }
  if (found) post();
}

let postTimer;
/** Sends fresh data to the panel (coalesced, so a burst of updates draws once). */
function post() {
  updateStatusBar();
  clearTimeout(postTimer);
  postTimer = setTimeout(() => {
    if (view) view.webview.postMessage({ type: 'state', state: currentState() });
  }, 40);
}

/**
 * The view header names the project this window works in: "Kaya AI". (With a single view VS Code puts the
 * extension's name in front; the Browsers view below keeps the header the project's own.) Several folders:
 * the first, with "+2" after it. No folder: "Accounts".
 */
function updateViewTitle() {
  if (!view) return;
  const dirs = workspaceFolders();
  view.title = dirs.length ? path.basename(dirs[0]) || dirs[0] : 'Accounts';
  view.description = dirs.length > 1 ? `+${dirs.length - 1}` : undefined;
}

const panelProvider = {
  resolveWebviewView(webviewView) {
    view = webviewView;
    updateViewTitle();
    webviewView.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'media')] };
    webviewView.webview.html = panelHtml(webviewView.webview);
    webviewView.webview.onDidReceiveMessage((msg) => onMessage(msg).catch((e) => vscode.window.showErrorMessage(`Claude Accounts could not finish that: ${e.message}`)));
    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        post();
        autoRefreshVisible(true);
      }
    });
    webviewView.onDidDispose(() => {
      view = null;
    });
  },
};

async function onMessage(msg) {
  const account = msg.key !== undefined ? findAccount(msg.key) : null;
  switch (msg.type) {
    case 'ready':
      log.info('panel ready');
      return post();
    case 'select':
      selectedKey = lib.normalizeDir(msg.key);
      post(); // draw the new account right away, then save the choice
      autoRefresh(account || selectedAccount(), true);
      return ctx.globalState.update('selected', selectedKey);
    case 'refreshAll':
      return refreshAllUsage(Array.isArray(msg.keys) ? msg.keys.map(String) : undefined);
    case 'stopRefresh':
      return stopRefreshing();
    case 'renewLogin':
      return renewLogin(account);
    case 'refreshUsage':
      return checkUsage(account);
    case 'activity':
      // Any use of the panel counts as "looking": refresh if the numbers are due (rate limited inside).
      return autoRefreshVisible(true);
    case 'period':
      periodId = msg.period;
      await ctx.globalState.update('period', periodId);
      return post();
    case 'switch':
      return switchTo(account);
    case 'signIn':
      return signIn(account);
    case 'newSession':
      return newSession(account);
    case 'openProject':
      return openProject(msg.path);
    case 'reorder': {
      // Saves the new account order (drag and drop in the panel). Accounts not in the message keep their place at the end.
      const order = new Map((msg.keys || []).map((k, i) => [lib.normalizeDir(k), i]));
      const sorted = accounts().sort((x, y) => (order.get(key(x)) ?? 1e9) - (order.get(key(y)) ?? 1e9));
      await saveAccounts(sorted);
      log.info(`account order: ${sorted.map((a) => a.label).join(', ')}`);
      return post();
    }
    case 'openSession':
      return openSession({ account, sessionId: msg.id, newTab: Boolean(msg.newTab) });
    case 'resume':
      return resumeInTerminal({ account, sessionId: msg.id });
    case 'deleteChat':
      return deleteSession({ account, sessionId: msg.id });
    case 'copyId':
      await vscode.env.clipboard.writeText(msg.id);
      return vscode.window.setStatusBarMessage('Chat ID copied', 2000);
    case 'addAccount':
      return addAccount(msg.group);
    case 'openUsage':
      return vscode.env.openExternal(vscode.Uri.parse(USAGE_URL));
    case 'autoStart': {
      if (!account) return undefined;
      const item = { key: key(account), start: Number(msg.start) };
      if (msg.on) {
        const r = autostart.add(autoList(), item);
        if (!r.error) changeAuto((list) => autostart.add(list, item).list);
        else vscode.window.showWarningMessage(`That window cannot be scheduled: ${{ past: 'its start time has passed', 'too far ahead': 'it is too far ahead' }[r.error] || r.error}.`);
      }
      markAuto(item, Boolean(msg.on)); // before the removal, so no other window ticks it again in between
      if (!msg.on) changeAuto((list) => autostart.remove(list, item));
      armAutoStarts();
      return post();
    }
    case 'rate':
      return rateNow();
    case 'hideRate':
      await saveRating(rating.hideHint(ratingState()));
      return post();
    default:
      return undefined;
  }
}

// ---------- Live data ----------

const pending = new Map(); // job key -> { timer, parts }
const watchers = new Map(); // watch key -> FSWatcher
const historyRuns = new Map(); // history key -> { again }

/**
 * The sign-in status from Claude's files, without starting Claude: for a login that needs renewing, an emptied one
 * or one being rewritten. Keeps the plan an earlier `claude auth status` found (the files do not record it).
 */
function signInFromFiles(account, block) {
  const files = lib.statusFromFiles(account.configDir);
  const cached = statusCache.get(key(account));
  const none = { email: '', orgName: '', plan: '' };
  if (block === 'empty') return { ...(files || cached || none), loggedIn: false, fromFiles: true };
  return { ...none, ...(cached && cached.loggedIn ? cached : {}), ...(files || {}), plan: (files && files.plan) || (cached && cached.plan) || '', loggedIn: true, error: undefined, fromFiles: true };
}

/** The sign-in status, asked once for all windows (see once.js), and again when the login file changes. */
async function readSignIn(account) {
  const dir = account.configDir;
  // `claude auth status` renews a login whose access token has run out or runs out within 5 minutes (10 are kept here,
  // see lib.BACKGROUND_MARGIN_MS), and a refused renewal empties it. This check runs by itself (every 5 minutes, when a window opens, when the login file
  // changes), so it must never be what renews a login: those are read from the files (see lib.autoCheckBlock).
  const block = lib.autoCheckBlock(lib.loginState(dir), Date.now(), lib.BACKGROUND_MARGIN_MS);
  if (block) return signInFromFiles(account, block);
  try {
    return await oneCheck.once({
      dir: dataDir(),
      configDir: dir,
      kind: 'status',
      maxAgeMs: STATUS_MS - 30 * 1000,
      stamp: () => oneCheck.loginChangedAt(dir),
      keep: (s) => !s.error && !s.fromFiles, // a failure in this editor says nothing about the others
      job: async ({ child }) => {
        const late = lib.autoCheckBlock(lib.loginState(dir), Date.now(), lib.BACKGROUND_MARGIN_MS); // waiting for the account's lock may have taken a while
        if (late) return signInFromFiles(account, late);
        const s = await lib.readStatus(dir, claudeCommand(), undefined, child); // looks once more right before Claude starts
        return s.blocked ? signInFromFiles(account, s.blocked) : s;
      },
    });
  } catch (e) {
    log.warn(`sign-in check for ${account.label}: ${e.message}`);
    return statusCache.get(key(account)) || lib.statusFromFiles(dir) || { loggedIn: false, email: '', orgName: '', plan: '', error: e.message };
  }
}

async function load(account, parts) {
  const k = key(account);
  const jobs = [];
  if (parts.has('status')) {
    jobs.push(readSignIn(account).then((s) => statusCache.set(k, s)));
  }
  if (parts.has('plan')) {
    jobs.push(lib.readAccountId(account.configDir).then((id) => accountIds.set(k, id)));
    jobs.push(lib.readOrgId(account.configDir).then((id) => orgIds.set(k, id)));
    jobs.push(
      lib.readPlanUsage(account.configDir).then((p) => {
        if (p) offerPlan(k, p); // Claude's saved copy, used if it is newer than what the panel has
      })
    );
  }
  if (parts.has('history')) jobs.push(loadHistory(account));
  if (parts.has('history')) refreshActivitySoon(); // a chat file grew
  await Promise.allSettled(jobs);
  post();
}

/** Reads chats and model usage from the real history folder, one read at a time per folder. */
/**
 * Keeps what each finished 5-hour session used: replies and tokens per model, read from the chat
 * transcripts and stored with the session in the usage history (kept for three years). Together with the
 * session peaks and weekly samples this is the data for learning how you use your limits. Sessions are
 * matched by time, so with accounts used at the same moment a session can include the other's replies.
 */
let archivedAt = 0;
async function archiveModels(account) {
  if (Date.now() - archivedAt < 10 * 60 * 1000) return;
  archivedAt = Date.now();
  const closed = Date.now() - 10 * 60 * 1000;
  const sharing = accounts().filter((a) => histKey(a) === histKey(account));
  const pending = [];
  for (const a of sharing) {
    const acc = usageHistory.accounts[key(a)];
    if (!acc) continue;
    for (const w of Object.values(acc.windows)) if (w.models === undefined && w.end < closed) pending.push({ ...w, key: key(a) });
  }
  if (!pending.length) return;
  const records = await lib.readReplyRecords(lib.historyDir(account.configDir), Math.min(...pending.map((w) => w.start)));
  for (const w of pending) {
    // Looked up again: the history may have been refreshed meanwhile. A joined session is stored under its old folder.
    const models = history.modelMix(records, w.start, w.end, lib.modelName);
    const ids = rawHistory.ids || {};
    const stores = [usageHistory.accounts[w.key], ...Object.keys(rawHistory.accounts).filter((k) => k === w.key || (ids[k] && ids[k] === ids[w.key])).map((k) => rawHistory.accounts[k])];
    for (const acc of stores) {
      const hit = acc && Object.values(acc.windows).find((x) => Math.abs(x.end - w.end) <= 15 * 60 * 1000);
      if (hit && hit.models === undefined) hit.models = models;
    }
  }
  saveHistorySoon();
}

/** Saves every recorded session (and what it used) as JSON or CSV, for your own analysis. */
async function exportUsage() {
  const labels = Object.fromEntries(accounts().map((a) => [key(a), a.label]));
  const rows = history.exportRows(usageHistory, labels);
  if (!rows.length) return vscode.window.showInformationMessage('No sessions are recorded yet. They appear as you use Claude with the panel open.');
  const target = await vscode.window.showSaveDialog({
    defaultUri: vscode.Uri.file(path.join(os.homedir(), 'claude-usage-history.json')),
    filters: { JSON: ['json'], CSV: ['csv'] },
    saveLabel: 'Export Usage History',
  });
  if (!target) return undefined;
  const text = /\.csv$/i.test(target.fsPath) ? history.toCsv(rows) : JSON.stringify(rows, null, 2);
  await vscode.workspace.fs.writeFile(target, Buffer.from(text, 'utf8'));
  return vscode.window.showInformationMessage(`Exported ${rows.length} sessions to ${path.basename(target.fsPath)}.`);
}

async function loadHistory(account) {
  const hk = histKey(account);
  const run = historyRuns.get(hk);
  if (run) {
    run.again = true; // a read is in progress; repeat once it finishes
    return;
  }
  const state = { again: false };
  historyRuns.set(hk, state);
  try {
    do {
      state.again = false;
      const dir = lib.historyDir(account.configDir);
      const [chats, models] = await Promise.allSettled([lib.listSessions(dir), lib.readModelUsage(dir)]);
      if (chats.status === 'fulfilled') {
        chatsCache.set(hk, chats.value);
        resolveFolders(chats.value); // runs in the background; the panel redraws when names are found
      }
      if (models.status === 'fulfilled') modelsCache.set(hk, models.value);
      archiveModels(account).catch((e) => log.warn(`usage archive: ${e.message}`));
      if (state.again) post();
    } while (state.again);
  } finally {
    historyRuns.delete(hk);
  }
}

/** Coalesces bursts of file events into one re-read; a shared history is read once for all its accounts. */
function schedule(account, ...parts) {
  for (const part of parts) {
    const jobKey = part === 'history' ? `h:${histKey(account)}` : `a:${key(account)}`;
    const entry = pending.get(jobKey) || { parts: new Set() };
    entry.parts.add(part);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      pending.delete(jobKey);
      load(account, entry.parts);
    }, DEBOUNCE_MS);
    pending.set(jobKey, entry);
  }
}

function watch(watchKey, target, options, onFile) {
  if (watchers.has(watchKey)) return;
  try {
    const w = fs.watch(target, options, (_e, file) => onFile(String(file || '')));
    w.on('error', () => {
      w.close();
      watchers.delete(watchKey); // folder removed; re-attached on the next tick if it comes back
    });
    watchers.set(watchKey, w);
  } catch {
    // folder does not exist yet; re-attached on the next tick
  }
}

function watchAll() {
  const wanted = new Set(['relay']);
  for (const account of accounts()) {
    // Every reply, new chat and title change lands in the history folder.
    const hk = `h:${histKey(account)}`;
    wanted.add(hk);
    watch(hk, lib.projectsPath(lib.historyDir(account.configDir)), { recursive: true }, (file) => {
      if (!file || /\.jsonl?$/i.test(file)) schedule(account, 'history');
    });
    // Claude rewrites .claude.json when it refreshes plan usage; signing in writes .credentials.json.
    const settingsFile = lib.claudeJsonPath(account.configDir);
    const ak = `a:${key(account)}`;
    wanted.add(ak);
    watch(ak, path.dirname(settingsFile), {}, (file) => {
      const name = file.toLowerCase();
      if (name === path.basename(settingsFile).toLowerCase()) schedule(account, 'plan');
      if (name === '.credentials.json') schedule(account, 'status', 'plan', 'history');
    });
  }
  for (const [k, w] of watchers) {
    if (!wanted.has(k)) {
      w.close();
      watchers.delete(k);
    }
  }
}

function loadAll() {
  return Promise.allSettled([
    ...accounts().map((a) => load(a, new Set(['status', 'plan']))),
    ...oncePerHistory().map((a) => load(a, new Set(['history']))),
  ]);
}

function updateStatusBar() {
  if (!statusBar) return;
  const current = accounts().find(isActive);
  const plan = current && planCache.get(key(current));
  const status = current && statusCache.get(key(current));
  statusBar.text = current ? `$(account) ${current.label}${plan && plan.session ? ` · ${plan.session.percent}%` : ''}` : '$(account) Claude';
  statusBar.tooltip = current
    ? `Claude account: ${current.label}${status && status.plan ? ` (${status.plan})` : ''}` +
      (plan && plan.session ? `\nSession ${plan.session.percent}% · weekly ${plan.weekly ? plan.weekly.percent : '?'}%` : '') +
      '\nClick to switch account'
    : 'Claude is using a login folder that is not in your list. Click to switch.';
  statusBar.show();
}

// ---------- Where chats open: our own chat tab, or the Claude extension ----------

/** Our chat tab unless the setting asks for the Claude extension (and it is installed). */
const useChatTab = () => cfg().get('openChatsIn', 'tab') !== 'claudeCode' || !hasClaudeExtension();

// ---------- Opening chats in the Claude extension ----------

/**
 * Opens a chat in the Claude extension. Normally the same way a click in Claude's own chat list does
 * (sidebar or tab, as you set Claude to open); newTab always uses an editor tab, like Claude's
 * "Open in New Tab" command. A chat already open in a tab is brought to the front instead.
 */
async function openInClaude(sessionId, newTab = false) {
  try {
    if (newTab) await vscode.commands.executeCommand(CLAUDE_OPEN, sessionId);
    else await vscode.commands.executeCommand(CLAUDE_OPEN, sessionId, undefined, undefined, undefined, true, { programmatic: 'honor-preferred-location' });
    return true;
  } catch (e) {
    vscode.window.showErrorMessage(`Could not open the chat in the Claude Code extension: ${e.message}. Check that it is installed and enabled.`);
    return false;
  }
}

/**
 * Points this window, and only this window, at a login folder. The Claude extension runs in the same
 * extension host and starts every Claude process with this process's environment (its own setting only
 * overrides it when CLAUDE_CONFIG_DIR is set there), so setting it here is per window. New terminals get it
 * through this window's terminal environment. Nothing user-wide is written, so other windows keep theirs.
 */
function useInThisWindow(dir) {
  windowDir = dir || '';
  if (windowDir) process.env[lib.ENV_KEY] = windowDir;
  else delete process.env[lib.ENV_KEY];
  const terms = ctx && ctx.environmentVariableCollection;
  if (!terms) return;
  if (windowDir) terms.replace(lib.ENV_KEY, windowDir);
  else terms.delete(lib.ENV_KEY);
}

const NUDGE = 'CLAUDE_ACCOUNTS_NUDGE';
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Makes the Claude extension in this window pick up the new login folder now (its open chats and sidebar).
 * It looks again only when claudeCode.environmentVariables changes, and acts only when the folder it works out
 * is different. A marker added and removed at once does that: this window moves over, other windows work out
 * the same folder as before and stay as they are, and the settings file ends up as it was.
 */
async function nudgeClaude() {
  if (!hasClaudeExtension()) return;
  const c = vscode.workspace.getConfiguration('claudeCode');
  const before = (c.inspect('environmentVariables') || {}).globalValue;
  // Without CLAUDE_CONFIG_DIR as well: written back, it would override this window's account.
  const list = Array.isArray(before) ? lib.envListWithDir(before, '').filter((e) => !(e && e.name === NUDGE)) : [];
  nudging += 1; // these writes are ours: not a CLAUDE_CONFIG_DIR to take over
  try {
    await c.update('environmentVariables', [...list, { name: NUDGE, value: String(Date.now()) }], vscode.ConfigurationTarget.Global);
    await c.update('environmentVariables', before === undefined ? undefined : list, vscode.ConfigurationTarget.Global);
  } catch (e) {
    log.warn(`could not tell the Claude extension about the switch: ${e.message}`);
  } finally {
    nudging -= 1;
  }
}
let nudging = 0;

/**
 * Older versions kept the account in user-wide settings, which every window shares: a switch in one window
 * moved all of them and reloaded every open Claude chat everywhere (chats that were loading never opened).
 * Removes CLAUDE_CONFIG_DIR from those settings; each window keeps its own account instead.
 */
async function removeSharedAccountSettings() {
  let changed = false;
  if (hasClaudeExtension()) {
    const c = vscode.workspace.getConfiguration('claudeCode');
    const list = (c.inspect('environmentVariables') || {}).globalValue;
    const next = Array.isArray(list) ? lib.envListWithDir(list, '').filter((e) => !(e && e.name === NUDGE)) : list;
    if (Array.isArray(list) && !sameJson(next, list)) {
      await c.update('environmentVariables', next.length ? next : undefined, vscode.ConfigurationTarget.Global);
      changed = true;
    }
  }
  const t = vscode.workspace.getConfiguration('terminal.integrated');
  const env = (t.inspect(TERMINAL_ENV) || {}).globalValue;
  if (env && typeof env === 'object' && lib.ENV_KEY in env) {
    const next = lib.terminalEnvWithDir(env, '');
    await t.update(TERMINAL_ENV, Object.keys(next).length ? next : undefined, vscode.ConfigurationTarget.Global);
    changed = true;
  }
  if (changed) log.info('moved the account from user-wide settings to this window');
}

let adoptTimer;
/**
 * CLAUDE_CONFIG_DIR set in the user-wide Claude setting (by hand, or by an older version in another window)
 * would override every window's own account, so it is taken over as this window's account and then removed.
 * The removal waits a moment so the other windows read it first and take it over too.
 */
function adoptGlobalSetting() {
  if (nudging) return false;
  const dir = globalSettingDir();
  if (dir === null) return false;
  useInThisWindow(dir);
  ctx.workspaceState.update(WINDOW_KEY, dir);
  ctx.globalState.update(ACTIVE_KEY, dir);
  clearTimeout(adoptTimer);
  adoptTimer = setTimeout(() => removeSharedAccountSettings().catch((e) => log.warn(`settings: ${e.message}`)), 2000);
  return true;
}

let listedBefore = false; // this window's account was in the list at the last look
/**
 * Another window removed the account this window uses: move this window to the first account in the list,
 * so its chats do not carry on with an account that is no longer listed (or quietly use another one).
 */
function leaveRemovedAccount() {
  const listed = windowDir !== null && Boolean(findAccount(windowDir));
  const was = listedBefore;
  listedBefore = listed;
  if (!was || listed) return;
  const next = accounts()[0];
  if (!next) return;
  applyAccountSettings(next)
    .then(() => {
      listedBefore = true;
      post();
      vscode.window.showInformationMessage(`The account this window used was removed from the list, so it now uses ${next.label}.`);
      log.info(`account removed elsewhere; this window now uses ${next.label}`);
    })
    .catch((e) => log.warn(`moving off a removed account: ${e.message}`));
}

/** The account a window starts with: the one a chat was opened for, else this project's, else the one used last. */
function startingDir(context) {
  const exists = (d) => typeof d === 'string' && Boolean(findAccount(d));
  const p = context.globalState.get(PENDING_KEY);
  const here = workspaceFolders()[0] ? lib.normalizeDir(workspaceFolders()[0]) : '';
  if (p && Date.now() - p.at < PENDING_TTL && (!p.folder || p.folder === here) && exists(p.configDir)) return findAccount(p.configDir).configDir;
  const shared = globalSettingDir();
  if (shared !== null) return shared;
  const project = context.workspaceState && context.workspaceState.get(WINDOW_KEY);
  if (exists(project)) return project;
  const last = context.globalState.get(ACTIVE_KEY);
  if (exists(last)) return last;
  const env = process.env[lib.ENV_KEY] || '';
  // Nothing remembered: an account of your list, not a login that is not in it.
  const saved = savedAccounts();
  return saved.length && !exists(env) ? saved[0].configDir || '' : env;
}

async function applyAccountSettings(account) {
  const dir = account.configDir || '';
  useInThisWindow(dir);
  await ctx.workspaceState.update(WINDOW_KEY, dir);
  await ctx.globalState.update(ACTIVE_KEY, dir); // a new window starts on the account used last
  await nudgeClaude();
  selectedKey = key(account);
  await ctx.globalState.update('selected', selectedKey);
}

const remember = (account, folder, sessionId, newTab = false) =>
  ctx.globalState.update(PENDING_KEY, { sessionId: sessionId || null, newTab, folder: lib.normalizeDir(folder || ''), configDir: key(account), at: Date.now() });

/** After a reload or in a new window: open the chat that was asked for, once Claude is ready. */
async function openPending() {
  const p = ctx.globalState.get(PENDING_KEY);
  if (!p) return;
  if (!hasClaudeExtension()) {
    await ctx.globalState.update(PENDING_KEY, undefined);
    return;
  }
  const fresh = Date.now() - p.at < PENDING_TTL;
  const here = workspaceFolders()[0] ? lib.normalizeDir(workspaceFolders()[0]) : '';
  const rightPlace = (!p.folder || p.folder === here) && p.configDir === lib.normalizeDir(activeDir());
  if (!fresh) {
    await ctx.globalState.update(PENDING_KEY, undefined);
    return;
  }
  if (!rightPlace) return; // meant for another window that is still starting
  await ctx.globalState.update(PENDING_KEY, undefined);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (p.newTab) await vscode.commands.executeCommand(CLAUDE_OPEN, p.sessionId || undefined);
      else await vscode.commands.executeCommand(CLAUDE_OPEN, p.sessionId || undefined, undefined, undefined, undefined, true, { programmatic: 'honor-preferred-location' });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1500)); // Claude is still starting
    }
  }
}

const terminalName = (session) => `Claude: ${session.title.slice(0, 32)}`;

/**
 * For a chat that another organization wrote: which account should continue it? Returns that account to
 * keep Claude's saved thinking (and a warm prompt cache) usable, or null to use the account in use now.
 * Setting claudeAccounts.crossOrganizationChats: ask (default), original, or current. An answer is
 * remembered per chat.
 */
async function accountToKeepThinking(session, active) {
  const mode = cfg().get('crossOrganizationChats', 'ask');
  if (mode === 'current') return null;
  const list = accounts().map((a) => ({ key: key(a), label: a.label, accountId: accountIds.get(key(a)) || '', orgId: orgIds.get(key(a)) || '', signedIn: !signedOut(a) }));
  const { cross, owner } = orgs.crossOrganization(session.owners, list, { key: key(active), orgId: orgIds.get(key(active)) || '' });
  if (!cross) return null;
  const ownerAccount = findAccount(owner.key);
  if (mode === 'original') return ownerAccount;
  const remembered = (ctx.globalState.get('chatAccountChoice') || {})[session.id];
  if (remembered) return remembered === 'original' ? ownerAccount : null;
  const pick = await vscode.window.showInformationMessage(
    `"${session.title}" was started with ${owner.label}, in another organization. Claude cannot reuse its saved thinking with ${active.label}, so replies start slower and use more tokens. The messages, files and results all stay.`,
    'Use Original Account',
    'Use This Account'
  );
  if (!pick) return null;
  const choice = { ...(ctx.globalState.get('chatAccountChoice') || {}), [session.id]: pick === 'Use Original Account' ? 'original' : 'current' };
  await ctx.globalState.update('chatAccountChoice', choice);
  return pick === 'Use Original Account' ? ownerAccount : null;
}

async function openSession(arg) {
  // History is shared, so a chat always continues with the account Claude is using now.
  const picked = accountFrom(arg);
  const session = sessionFrom(arg, picked);
  const account = accounts().find(isActive) || picked;
  if (!account || !session) return;
  if (signedOut(account)) {
    const pick = await vscode.window.showWarningMessage(`Sign in to ${account.label} to open this chat.`, 'Sign In');
    if (pick) signIn(account);
    return;
  }
  // Two Claude processes writing one chat can mix up its messages: warn if it runs in a terminal.
  const running = vscode.window.terminals.find((t) => t.name === terminalName(session) && t.exitStatus === undefined);
  if (running) {
    const pick = await vscode.window.showWarningMessage(
      `"${session.title}" is running in a terminal.`,
      { modal: true, detail: 'Opening it in a Claude tab as well means two Claude processes write to the same chat. Finish there first (type /exit), then open it here.' },
      'Show Terminal',
      'Open Anyway'
    );
    if (pick === 'Show Terminal') running.show();
    if (pick !== 'Open Anyway') return;
  }
  const here = workspaceFolders()[0];
  const inThisFolder = Boolean(here) && lib.sameKey(lib.encodeProjectPath(here), session.projectKey);
  if (useChatTab()) {
    // The chat tab runs Claude in the chat's own folder, so no project has to be opened first.
    const dir = inThisFolder ? here : folderCache.get(String(session.projectKey).toLowerCase()) || (await lib.resolveProjectDir(session.projectKey, [session.cwd, ...workspaceFolders()]));
    if (!dir) {
      vscode.window.showWarningMessage(`This chat ran in ${session.cwd || session.projectKey}, which no longer exists, so it cannot continue.`);
      return;
    }
    // A chat written in another organization loses its saved thinking if another organization's account
    // continues it. Offer to continue with the account that wrote it (see orgs.js).
    const keep = await accountToKeepThinking(session, account);
    // Accounts with separate histories: the chat only exists in its own account's folder.
    const own = keep || (picked && histKey(picked) !== histKey(account) ? picked : null);
    if (own && signedOut(own)) {
      const pick = await vscode.window.showWarningMessage(`This chat belongs to ${own.label}, which is not signed in.`, 'Sign In');
      if (pick) signIn(own);
      return;
    }
    chat.open({ session, cwd: dir, account: own });
    noteUse('chat');
    return;
  }
  if (inThisFolder) {
    await openInClaude(session.id, Boolean(arg.newTab));
    return;
  }

  const folder = inThisFolder
    ? here
    : folderCache.get(String(session.projectKey).toLowerCase()) || (await lib.resolveProjectDir(session.projectKey, [session.cwd, ...workspaceFolders()]));
  if (!folder) {
    const pick = await vscode.window.showWarningMessage(
      `This chat ran in ${session.cwd || session.projectKey}, which no longer exists, so Claude cannot open it.`,
      'Show Chat File'
    );
    if (pick) await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(session.file));
    return;
  }
  const name = path.basename(folder) || folder;

  // A chat from another project: open that project (its folder, chats and context); the chat opens by itself.
  const pick = await vscode.window.showInformationMessage(
    `Open project ${name} to continue this chat?`,
    { modal: true, detail: `"${session.title}" belongs to ${folder}. VS Code opens that project, then the chat opens in Claude with ${account.label}.` },
    'This Window',
    'New Window'
  );
  if (!pick) return;
  await remember(account, folder, session.id, Boolean(arg.newTab));
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: pick === 'New Window' });
}

/** Opens a project in VS Code (this window), with its own chats and context. */
async function openProject(folder) {
  if (!folder || !fs.existsSync(folder)) {
    vscode.window.showWarningMessage(`${folder || 'That project'} is not on this PC any more.`);
    return;
  }
  const here = workspaceFolders()[0];
  if (here && lib.normalizeDir(here) === lib.normalizeDir(folder)) return;
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: false });
}

// ---------- Other actions ----------

async function switchTo(arg) {
  const account = accountFrom(arg);
  if (!account) return;
  if (isActive(account)) {
    // "In use" clicked: apply it again, whatever happened before, and move any chat in this window that
    // still runs on another login (one that started before a switch, or before this window set its account).
    if (signedOut(account)) return signIn(account);
    await applyAccountSettings(account);
    post();
    vscode.window.setStatusBarMessage(`$(account) ${account.label} applied again: chats in this window on another account move over after their current reply.`, 8000);
    log.info(`applied ${account.label} again in this window`);
    return moveOpenChatsToActiveAccount().catch((e) => log.warn(`moving open chats: ${e.message}`));
  }
  if (signedOut(account)) {
    const pick = await vscode.window.showWarningMessage(`${account.label} is not signed in yet.`, 'Sign In');
    if (pick === 'Sign In') signIn(account);
    return;
  }
  // No reload: the Claude extension notices the new login folder by itself. Chats, projects, memory,
  // skills and rules are shared, so only the engine changes.
  await applyAccountSettings(account);
  post();
  autoRefresh(account, true);
  autoShareConnectors();
  noteUse('switch');
  vscode.window.setStatusBarMessage(`$(account) This window now uses ${account.label}. Its open chats move over after their current reply; other windows keep their account.`, 8000);
  log.info(`switched this window to ${account.label}`);
  moveOpenChatsToActiveAccount().catch((e) => log.warn(`moving open chats: ${e.message}`));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let moving = 0;

/**
 * A Claude chat tab keeps the account its Claude process started with. This looks at the Claude
 * processes this window started (each one's sessions/<pid>.json says which login folder it uses) and
 * reopens every tab whose chat runs on another account, once that chat is idle (not replying, not waiting
 * on you): same chat with its history, same place, a fresh Claude process on this window's account. A tab
 * with no history yet (a new chat) reopens as a new chat. Chats already on the right account are left
 * alone. Chats it cannot place for sure are not guessed: you are told instead.
 */
async function moveOpenChatsToActiveAccount() {
  if (!hasClaudeExtension()) return; // chat tabs move over by themselves on their next message
  const run = ++moving;
  const isClaudeTab = (t) => t.input && typeof t.input.viewType === 'string' && /claudeVSCodePanel/i.test(t.input.viewType);
  const active = accounts().find(isActive);
  if (!active) return;
  const [parents] = await Promise.all([lib.processParents(), loadHistory(active)]);
  if (run !== moving) return;
  const chats = chatsCache.get(histKey(active)) || [];
  const tabs = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter(isClaudeTab);
  const folders = workspaceFolders().map((f) => lib.normalizeDir(f));
  const now = Date.now();
  for (const [pid, at] of closedPids) if (now - at > 2 * 60 * 1000) closedPids.delete(pid);
  const dirs = [...new Set([...accounts().map((a) => a.configDir || ''), '', process.env[lib.ENV_KEY] || ''])];
  const running = lib.liveSessions(dirs).filter(
    (s) => s.entrypoint === 'claude-vscode' && folders.includes(lib.normalizeDir(s.cwd)) && !closedPids.has(s.pid) && lib.startedBy(s.pid, process.pid, parents)
  );
  const found = lib.matchTabs(tabs.map((t) => t.label), chats, workspaceFolders()[0] || '');
  const { moves, unsure } = lib.planChatMoves(found, running, active.configDir);
  const home = (d) => lib.normalizeDir(d || path.join(os.homedir(), '.claude'));
  const behind = running.filter((s) => home(s.configDir) !== home(active.configDir) && !moves.some((p) => p && p.reopen === s.sessionId));
  const count = moves.filter(Boolean).length;
  log.info(`checked ${tabs.length} Claude tab(s), ${running.length} chat(s) running in this window: ${count} to move to ${active.label}${behind.length ? `, ${behind.length} not placed` : ''}`);
  if (behind.length) {
    const on = [...new Set(behind.map((s) => (findAccount(s.configDir) || { label: s.configDir || 'the default login' }).label))].join(', ');
    log.warn(`${behind.length} chat(s) here still run on ${on} (pids ${behind.map((s) => s.pid).join(', ')}; ${unsure} could not be matched to a tab)`);
    vscode.window.showWarningMessage(`${behind.length} chat${behind.length === 1 ? '' : 's'} in this window still run${behind.length === 1 ? 's' : ''} on ${on}. Close ${behind.length === 1 ? 'it' : 'them'} and open ${behind.length === 1 ? 'it' : 'them'} again from the chat list to use ${active.label}.`);
  }
  if (count) vscode.window.setStatusBarMessage(`$(sync~spin) Moving ${count} open chat${count === 1 ? '' : 's'} to ${active.label}: each reopens once its current reply is done.`, 15000);
  for (const [i, tab] of tabs.entries()) {
    if (!moves[i]) continue;
    const id = moves[i].reopen;
    const proc = running.find((s) => s.sessionId === id);
    // Wait while it replies or waits on you (a permission prompt), up to 30 minutes.
    for (let n = 0; proc && n < 900; n += 1) {
      if (run !== moving) return; // switched again meanwhile
      const status = lib.sessionStatus(proc.configDir, proc.pid);
      if (!status || status === 'idle') break;
      await sleep(2000);
    }
    if (run !== moving) return;
    const file = lib.chatFile(lib.historyDir(active.configDir), id) || (proc && lib.chatFile(lib.historyDir(proc.configDir), id));
    const all = vscode.window.tabGroups.all.flatMap((g) => g.tabs);
    const still = all.find((t) => t === tab) || all.find((t) => isClaudeTab(t) && t.label === tab.label && t.input === tab.input);
    if (!still) continue; // closed meanwhile
    const column = still.group.viewColumn;
    if (proc) closedPids.set(proc.pid, Date.now());
    await vscode.window.tabGroups.close(still, true);
    await sleep(300);
    if (file) await vscode.commands.executeCommand(CLAUDE_OPEN, id, undefined, column);
    else await vscode.commands.executeCommand(CLAUDE_OPEN, undefined, undefined, column);
    log.info(file ? `reopened chat ${id} ("${tab.label}") on ${active.label}` : `reopened new chat tab "${tab.label}" on ${active.label}`);
  }
}
const closedPids = new Map(); // Claude processes whose tab this window just closed: they may linger a moment

/** Signs an account out (Claude's own `auth logout` for that login folder). Chats, memory and skills stay. */
async function signOut(arg) {
  const account = accountFrom(arg);
  if (!account) return;
  const ok = await vscode.window.showWarningMessage(
    `Sign out ${account.label}?`,
    { modal: true, detail: `${isActive(account) ? 'Claude in this window is using this account right now, so it will stop working here until you sign in again or switch. ' : ''}Other windows that use this account stop too.Chats, memory and skills are kept; you can sign in again any time.` },
    'Sign Out'
  );
  if (ok !== 'Sign Out') return;
  const env = { ...process.env };
  delete env[lib.ENV_KEY];
  if (account.configDir) env[lib.ENV_KEY] = account.configDir;
  const logout = () => new Promise((resolve) => {
    execFile(claudeCommand(), ['auth', 'logout'], { env, timeout: 30000, windowsHide: true }, (err) => {
      if (err) vscode.window.showErrorMessage(`Could not sign out ${account.label}: ${err.message}`);
      else log.info(`signed out ${account.label}`);
      resolve();
    });
  });
  try {
    await oneCheck.exclusive(account.configDir, 'sign out', logout);
    oneCheck.forget(dataDir(), account.configDir);
  } catch (e) {
    vscode.window.showErrorMessage(`Could not sign out ${account.label}: ${e.message}`);
  }
  planCache.delete(key(account));
  await load(account, new Set(['status', 'plan']));
}

function signIn(arg) {
  const account = accountFrom(arg);
  if (!account) return;
  if (account.configDir) fs.mkdirSync(account.configDir, { recursive: true });
  // Claude runs directly in the terminal (no shell), so it works the same in PowerShell, cmd, bash or zsh.
  // `auth login` opens the browser sign-in; the panel notices the new login by itself.
  const { email } = statusCache.get(key(account)) || {};
  const known = email || (lib.statusFromFiles(account.configDir) || {}).email;
  claudeTerminal(`Sign in: ${account.label}`, account, ['auth', 'login', '--claudeai', ...(known ? ['--email', known] : [])]);
  vscode.window.setStatusBarMessage(`Sign in to ${account.label} in the browser that opened. The panel updates by itself.`, 15000);
}

function claudeTerminal(name, account, args, cwd) {
  // strictEnv: this window's terminal environment (its own account) would otherwise replace the account asked
  // for here, and a sign-in would then write one account's login into another account's folder.
  const env = { ...process.env };
  delete env[lib.ENV_KEY];
  if (account.configDir) env[lib.ENV_KEY] = account.configDir;
  const term = vscode.window.createTerminal({ name, cwd, shellPath: claudeCommand(), shellArgs: args, env, strictEnv: true });
  term.show();
  return term;
}

async function newSession(arg) {
  const account = accountFrom(arg) || accounts().find(isActive);
  if (!account) return;
  if (signedOut(account)) return signIn(account);
  if (!isActive(account)) {
    // Another account: switch (no reload), then start the chat on it.
    await switchTo(account);
    await sleep(useChatTab() ? 0 : 800);
  }
  if (useChatTab()) chat.open({});
  else await openInClaude(undefined);
  noteUse('chat');
}

/**
 * Deletes a chat from this PC: its transcript, its attachment folder and its edit history move to the
 * Recycle Bin / Trash (restorable there). Refuses while the chat is running.
 */
async function deleteSession(arg) {
  const account = accountFrom(arg);
  const session = sessionFrom(arg, account);
  if (!account || !session) return;
  const running = vscode.window.terminals.find((t) => t.name === terminalName(session) && t.exitStatus === undefined);
  if (running || chat.isOpen(session.id) || Date.now() - session.mtimeMs < 2 * 60 * 1000) {
    vscode.window.showWarningMessage(`"${session.title}" is running right now. Finish it (or wait a couple of minutes) before deleting it.`);
    return;
  }
  const shared = accounts().filter((a) => histKey(a) === histKey(account)).length > 1;
  const ok = await vscode.window.showWarningMessage(
    `Delete "${session.title}"?`,
    {
      modal: true,
      detail: `It moves to the ${TRASH}, so you can restore it from there.${shared ? ' Chats are shared, so it disappears for every account.' : ''}`,
    },
    'Delete'
  );
  if (ok !== 'Delete') return;
  const dir = path.dirname(session.file);
  const targets = [
    session.file,
    path.join(dir, session.id),
    path.join(lib.historyDir(account.configDir), 'file-history', session.id),
    account.configDir ? path.join(account.configDir, 'file-history', session.id) : '',
  ].filter((p, i, all) => p && all.indexOf(p) === i && fs.existsSync(p));
  try {
    for (const p of targets) await vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true });
    log.info(`deleted chat ${session.id} (${targets.length} items to the ${TRASH})`);
    vscode.window.setStatusBarMessage(`Deleted "${session.title}" (in the ${TRASH})`, 5000);
  } catch (e) {
    vscode.window.showErrorMessage(`Could not delete the chat: ${e.message}`);
  }
  schedule(account, 'history');
}

/** Kept as a right-click option: continue a chat in a terminal without switching the Claude panel. */
async function resumeInTerminal(arg) {
  const account = accountFrom(arg);
  const session = sessionFrom(arg, account);
  if (!account || !session) return;
  const folder = await lib.resolveProjectDir(session.projectKey, [session.cwd, ...workspaceFolders()]);
  if (!folder) {
    vscode.window.showWarningMessage(`This chat ran in ${session.cwd || session.projectKey}, which no longer exists.`);
    return;
  }
  claudeTerminal(terminalName(session), account, ['--resume', session.id], folder);
}

async function searchAllChats() {
  const items = [];
  for (const a of oncePerHistory()) {
    const set = accounts().filter((x) => histKey(x) === histKey(a));
    const owner = set.find(isActive) || set.find((x) => !signedOut(x)) || a;
    for (const session of chatsCache.get(histKey(a)) || []) {
      const folder = path.basename((session.cwd || session.projectKey).replace(/[\\/]+$/, '')) || session.cwd;
      items.push({ label: session.title, description: `${folder} · ${lib.fmtAgoShort(session.mtimeMs)}`, account: owner, session });
    }
  }
  if (!items.length) return vscode.window.showInformationMessage('No chats yet. Start one with New Session.');
  const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Search chats in all accounts', matchOnDescription: true });
  if (choice) await openSession({ account: choice.account, session: choice.session });
}

async function addAccount() {
  const how = await vscode.window.showQuickPick(
    [
      { id: 'new', label: '$(sign-in) Sign in with another Claude account', detail: 'Opens the Claude sign-in in your browser. Each account gets its own login folder.' },
      { id: 'existing', label: '$(folder-opened) Use a login folder already on this computer', detail: 'For a Claude account that is already signed in (a folder used as CLAUDE_CONFIG_DIR).' },
    ],
    { placeHolder: 'Add an account' }
  );
  if (!how) return;

  let label;
  let dir;
  if (how.id === 'existing') {
    const picked = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      openLabel: 'Use this login folder',
      defaultUri: vscode.Uri.file(os.homedir()),
    });
    if (!picked || !picked[0]) return;
    dir = picked[0].fsPath;
    const guess = path.basename(dir).replace(/^\.?claude-?/i, '');
    label = await vscode.window.showInputBox({ prompt: 'Name to show for this account', validateInput: (v) => (!v.trim() ? 'Enter a name' : accounts().some((a) => a.label.toLowerCase() === v.trim().toLowerCase()) ? 'Another account already has this name. Pick a different one.' : null), value: guess ? guess.charAt(0).toUpperCase() + guess.slice(1) : '', ignoreFocusOut: true });
  } else {
    label = await vscode.window.showInputBox({
      prompt: 'Name for the new account',
      placeHolder: 'For example: Work',
      ignoreFocusOut: true,
      validateInput: (v) => (!v.trim() ? 'Enter a name' : accounts().some((a) => a.label.toLowerCase() === v.trim().toLowerCase()) ? 'Another account already has this name. Pick a different one.' : null),
    });
    if (label) {
      const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'account';
      // Next to the shared home when one is set (keeps everything on one drive), else in your user folder.
      const base = homeDir() ? path.dirname(homeDir()) : os.homedir();
      dir = path.join(base, '.claude-accounts', slug);
    }
  }
  if (!label || !dir) return;
  label = label.trim();
  if (accounts().some((a) => key(a) === lib.normalizeDir(dir))) {
    vscode.window.showWarningMessage(`That login folder is already in the list: ${dir}`);
    return;
  }
  const account = { label, group: 'Accounts', configDir: dir };
  ensureAccountLinks(account); // with a shared home: same projects, chats, memory, skills and rules
  setTimeout(autoShareConnectors, 60 * 1000); // after the first sign-in, give the new account the shared connectors
  await saveAccounts([...accounts(), account]); // keeps the default account when this is the first one added
  selectedKey = lib.normalizeDir(dir);
  await ctx.globalState.update('selected', selectedKey);
  post();
  if (how.id === 'new') signIn(account);
}

async function removeAccount(arg) {
  const account = accountFrom(arg);
  if (!account) return;
  if (isActive(account)) return vscode.window.showWarningMessage('Switch to another account before removing this one.');
  const ok = await vscode.window.showWarningMessage(`Remove ${account.label} from the list?`, { modal: true, detail: 'Its login and chats stay on disk.' }, 'Remove');
  if (ok !== 'Remove') return;
  await saveAccounts(accounts().filter((a) => key(a) !== key(account)));
}

async function pickAccount() {
  const items = accounts().map((a) => {
    const s = statusCache.get(key(a));
    const plan = planCache.get(key(a));
    return {
      label: `${isActive(a) ? '$(pass-filled)' : '$(circle-large-outline)'} ${a.label}`,
      description: s && !s.loggedIn ? 'not signed in' : [s && s.plan, plan && plan.session ? `5h ${plan.session.percent}%` : '', plan && plan.weekly ? `week ${plan.weekly.percent}%` : ''].filter(Boolean).join(' · '),
      account: a,
    };
  });
  const choice = await vscode.window.showQuickPick(items, { placeHolder: 'Which account should Claude use?' });
  if (choice && choice.account) await switchTo(choice.account);
}

let log = { info() {}, warn() {}, error() {} };

function activate(context) {
  ctx = context;
  log = vscode.window.createOutputChannel('Claude Accounts', { log: true });
  context.subscriptions.push(log);
  disposed = false;
  activatedAt = Date.now();
  wake = null;
  log.info(`activated v${context.extension ? context.extension.packageJSON.version : '?'}`);
  // This window's account, first of all, so the Claude extension starts its chats here on it.
  const envBefore = lib.normalizeDir(process.env[lib.ENV_KEY]);
  useInThisWindow(startingDir(context));
  // Remembered from the first start on, not only after a switch: the next reload keeps this account.
  if (context.workspaceState && findAccount(windowDir) && (typeof context.workspaceState.get(WINDOW_KEY) !== 'string' || lib.normalizeDir(context.workspaceState.get(WINDOW_KEY)) !== lib.normalizeDir(windowDir))) context.workspaceState.update(WINDOW_KEY, windowDir);
  const hadShared = globalSettingDir() !== null; // removing it tells the Claude extension by itself
  removeSharedAccountSettings().catch((e) => log.warn(`settings: ${e.message}`));
  const claudeExt = vscode.extensions.getExtension('anthropic.claude-code');
  // The Claude extension started first (a restored chat tab): let it move to this window's account.
  if (!hadShared && claudeExt && claudeExt.isActive && envBefore !== lib.normalizeDir(windowDir)) nudgeClaude();
  const startAccount = findAccount(windowDir);
  log.info(`this window uses ${startAccount ? startAccount.label : windowDir || 'the default login'}`);
  // A chat tab the Claude extension restored before this ran may have started on another login: move it.
  // Chats already on this window's account are left alone, so this does nothing in the usual case.
  if (startAccount) {
    const startCheck = setTimeout(() => {
      if (!disposed) moveOpenChatsToActiveAccount().catch((e) => log.warn(`moving open chats: ${e.message}`));
    }, 10000);
    context.subscriptions.push({ dispose: () => clearTimeout(startCheck) });
  }
  listedBefore = Boolean(startAccount);
  periodId = context.globalState.get('period', '7d');
  selectedKey = startAccount ? key(startAccount) : context.globalState.get('selected', '');
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'claudeAccounts.pick';
  autoBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
  autoBar.command = 'claudeAccounts.autoStarts';

  chat.init({
    ctx: context,
    log,
    claudeCommand,
    activeAccount: () => accounts().find(isActive) || accounts()[0],
    handoffModel: () => cfg().get('handoffModel', 'haiku'),
    // The accounts a chat can be handed to, with their numbers (see handoff.rank).
    candidates: () =>
      accounts().map((a) => {
        const p = planCache.get(key(a));
        return {
          key: key(a),
          label: a.label,
          account: a,
          signedIn: !signedOut(a),
          weeklyPercent: p && p.weekly ? p.weekly.percent : NaN,
          weeklyResetsAt: p && p.weekly ? p.weekly.resetsAt : null,
          sessionPercent: p && p.session ? p.session.percent : 0,
          sessionResetsAt: p && p.session ? p.session.resetsAt : null,
        };
      }),
    // A chat tab gets the usage line with every reply, so the panel updates without the relay.
    onUsage: (account, event) => {
      if (!account) return;
      offerPlan(key(account), live.planFromEvent({ at: Date.now(), event }, planCache.get(key(account))));
      post();
    },
    onChatChanged: () => oncePerHistory().forEach((a) => schedule(a, 'history')),
  });

  const tick = setInterval(() => {
    awake();
    warnEndingLogins();
    linkAllAccounts();
    watchAll();
    accounts().forEach((a) => schedule(a, 'plan'));
    oncePerHistory().forEach((a) => schedule(a, 'history'));
    refreshActivity();
    refreshHistory();
    syncSettings();
    // Every minute: re-read Claude's saved usage and chats (above), apply any reset, redraw.
    handleResets();
    post();
    autoRefreshVisible();
    syncPhone().catch((e) => log.warn(`phone: ${e.message}`));
    rollAutoStarts();
    if (autostart.due(autoList()).length || autostart.missed(autoList()).length) runAutoStarts().catch(() => {});
    else armAutoStarts();
  }, TICK_MS);
  const refreshTick = setInterval(() => autoRefreshVisible(), 10 * 1000); // checks the interval, so the cadence is refreshSeconds
  const statusTick = setInterval(() => accounts().forEach((a) => schedule(a, 'status')), STATUS_MS);
  const reg = (id, fn) => vscode.commands.registerCommand(id, fn);
  const mcpView = mcpStatus.register({
    vscode,
    log,
    accounts: () => accounts().filter((a) => a.configDir && !signedOut(a)).map((a) => ({ key: a.configDir, label: a.label, dir: a.configDir })),
    // cwd is the home folder so a project's .mcp.json servers are not mixed in; a failed server still prints the list
    // (a killed or timed-out run is an error)
    // `claude mcp list` renews a login whose access token ran out; one button checks every account, so such a login
    // is left out (listed under "Could not check") rather than renewed in bulk.
    run: (a) =>
      lib.autoCheckBlock(lib.loginState(a.dir), Date.now(), lib.BACKGROUND_MARGIN_MS)
        ? Promise.reject(new Error(IDLE_NOT_CHECKED))
        : claudeFor({ configDir: a.dir }, ['mcp', 'list'], { timeout: 90000, cwd: os.homedir(), lenient: true, margin: lib.BACKGROUND_MARGIN_MS }),
    store: {
      read: () => {
        try {
          return shared.readJson(path.join(dataDir(), 'mcp-status.json'));
        } catch {
          return null;
        }
      },
      write: (data) => {
        try {
          fs.mkdirSync(dataDir(), { recursive: true });
          shared.writeAtomic(path.join(dataDir(), 'mcp-status.json'), data);
        } catch (err) {
          log.warn(`mcp: result not saved: ${err.message}`);
        }
      },
    },
  });
  const browserView = browsers.register({ vscode, log, accounts: () => accounts().filter((a) => a.configDir && !signedOut(a)).map((a) => ({ label: a.label, dir: a.configDir })), home: homeDir, script: () => path.join(dataDir(), 'bin', 'chrome-link.js'), helperDir: () => path.join(dataDir(), chromeHelper.FOLDER) });

  context.subscriptions.push(
    statusBar,
    autoBar,
    {
      dispose: () => {
        clearInterval(tick);
        clearInterval(statusTick);
        clearInterval(refreshTick);
        clearTimeout(resetTimer);
        clearTimeout(adoptTimer);
        clearTimeout(sharedWatchTimer);
        clearTimeout(syncTimer);
        if (sharedWatch) sharedWatch.close();
        disposed = true;
        clearTimeout(autoTimer);
        clearTimeout(historySaveTimer);
        if (historyDirty) saveHistory();
        clearTimeout(activitySoonTimer);
        saveActivityCache(true);
        watchers.forEach((w) => w.close());
      },
    },
    vscode.window.onDidChangeWindowState((w) => w.focused && autoRefreshVisible(true)),
    vscode.window.registerWebviewViewProvider(VIEW_ID, panelProvider, { webviewOptions: { retainContextWhenHidden: true } }),
    reg('claudeAccounts.refreshUsage', () => checkUsage(selectedAccount())),
    reg('claudeAccounts.switch', switchTo),
    reg('claudeAccounts.pick', pickAccount),
    reg('claudeAccounts.signIn', signIn),
    reg('claudeAccounts.signOut', signOut),
    ...browserView.disposables,
    reg('claudeAccounts.browsersRefresh', browserView.refresh),
    reg('claudeAccounts.browsersConnect', browserView.connect),
    reg('claudeAccounts.browsersSameWindow', browserView.sameWindow),
    reg('claudeAccounts.browsersDisconnect', browserView.disconnect),
    ...mcpView.disposables,
    reg('claudeAccounts.mcpRefresh', mcpView.refresh),
    reg('claudeAccounts.mcpCopyDetail', mcpView.copyDetail),
    reg('claudeAccounts.newSession', newSession),
    // The chat icon: a new chat in Claude Code (where you set it to open); our own tab only without that extension.
    reg('claudeAccounts.openChat', () => (hasClaudeExtension() ? openInClaude(undefined) : chat.open({}))),
    reg('claudeAccounts.openSession', openSession),
    reg('claudeAccounts.resumeInTerminal', resumeInTerminal),
    reg('claudeAccounts.deleteSession', deleteSession),
    reg('claudeAccounts.copySessionId', (arg) => arg && arg.sessionId && vscode.env.clipboard.writeText(arg.sessionId)),
    reg('claudeAccounts.searchSessions', searchAllChats),
    reg('claudeAccounts.rate', rateNow),
    reg('claudeAccounts.setupProjectContext', setupProjectContext),
    reg('claudeAccounts.handOff', () => chat.handOffActive()),
    reg('claudeAccounts.shareConnectors', () => shareConnectors()),
    reg('claudeAccounts.exportUsage', exportUsage),
    reg('claudeAccounts.autoStarts', manageAutoStarts),
    reg('claudeAccounts.testAutoStart', testAutoStart),
    reg('claudeAccounts.simulateAlert', simulateAlert),
    reg('claudeAccounts.openUsagePage', () => vscode.env.openExternal(vscode.Uri.parse(USAGE_URL))),
    reg('claudeAccounts.refresh', () => {
      loadAll();
      refreshAllUsage();
    }),
    reg('claudeAccounts.add', () => addAccount()),
    reg('claudeAccounts.pairPhone', pairPhone),
    reg('claudeAccounts.unpairPhones', unpairPhones),
    reg('claudeAccounts.remove', removeAccount),
    reg('claudeAccounts.toggleLiveUsage', async () => {
      const on = cfg().get('liveUsage', true);
      await cfg().update('liveUsage', !on, vscode.ConfigurationTarget.Global);
      vscode.window.showInformationMessage(
        on ? 'Live usage is off. Usage now updates when Claude saves it or when you press refresh.' : 'Live usage is on. It starts with the next message in a newly opened Claude chat.'
      );
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (disposed) return;
      if (e.affectsConfiguration('claudeAccounts.liveUsage') || e.affectsConfiguration(`claudeCode.${RELAY_SETTING}`)) setupRelay();
      if (e.affectsConfiguration('claudeAccounts')) {
        leaveRemovedAccount();
        watchAll();
        syncSettings();
        if (['autoStartAll', 'autoStartInBackground', 'claudePath', 'homeDir'].some((k) => e.affectsConfiguration(`claudeAccounts.${k}`))) syncAgent();
        if (e.affectsConfiguration('claudeAccounts.homeDir')) {
          watchShared();
          installChromeCommand();
        }
        if (e.affectsConfiguration('claudeAccounts.homeDir') || e.affectsConfiguration('claudeAccounts.accounts')) loadUsageHistory();
        if (e.affectsConfiguration('claudeAccounts.phone')) {
          if (phoneServer && e.affectsConfiguration('claudeAccounts.phone.port')) phoneServer.stop();
          syncPhone().catch((err) => log.warn(`phone: ${err.message}`));
        }
        loadAll();
      } else if (e.affectsConfiguration('claudeCode.environmentVariables')) {
        adoptGlobalSetting();
        post();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      updateViewTitle();
      post();
    }),
    // The Claude extension installed or removed: relay and account setting follow.
    vscode.extensions.onDidChange(() => {
      setupRelay();
      post();
    })
  );
  updateStatusBar();
  watchAll();
  importEditorState();
  loadUsageHistory();
  watchShared();
  syncSettings();
  installChromeCommand();
  watchRelayFiles();
  linkAllAccounts();
  loadAll();
  setupRelay();
  setTimeout(() => openPending(), 1500);
  const phoneTimer = setTimeout(() => syncPhone().catch((e) => log.warn(`phone: ${e.message}`)), 3000);
  context.subscriptions.push({ dispose: () => clearTimeout(phoneTimer) }, { dispose: () => phoneServer && phoneServer.stop() });
  setTimeout(() => {
    rollAutoStarts();
    runAutoStarts().catch(() => {});
  }, 4000); // missed or due schedules from before a restart
  const activityTimer = setTimeout(() => refreshActivity(true), 3000); // after accounts are read, off the start-up path
  const agentTimer = setTimeout(syncAgent, 8000); // after the start-up work, so it does not slow it down
  context.subscriptions.push({ dispose: () => clearTimeout(agentTimer) });
  context.subscriptions.push({ dispose: () => clearTimeout(activityTimer) });
  const shareTimer = setTimeout(autoShareConnectors, 30 * 1000); // connectors added in one account reach the others
  context.subscriptions.push({ dispose: () => clearTimeout(shareTimer) });
}

// ---------- Phone access ----------

let phoneServer = null;

/** Every chat this PC knows, once each, with its folder as it is now (for the phone page). */
function phoneSessions() {
  const resolved = new Map([...folderCache].filter(([, v]) => v));
  const seen = new Set();
  const out = [];
  for (const list of chatsCache.values()) {
    for (const s of list || []) {
      if (!s || seen.has(s.id)) continue;
      seen.add(s.id);
      const cwd = s.cwd ? stateFolderPath(s, resolved) : '';
      out.push({ id: s.id, title: s.title, cwd, mtimeMs: s.mtimeMs });
    }
  }
  return out;
}

/** Accounts with their usage, for the phone page and for picking a project's account. */
function phoneAccounts() {
  const splits = usageSplits();
  return accounts().map((a) => {
    const p = planCache.get(key(a));
    return {
      split: splits.get(key(a)) || null,
      key: key(a),
      label: a.label,
      configDir: a.configDir,
      signedIn: !signedOut(a),
      sessionPercent: p && p.session ? p.session.percent : NaN,
      sessionResetsAt: p && p.session ? p.session.resetsAt : null,
      weeklyPercent: p && p.weekly ? p.weekly.percent : NaN,
      weeklyResetsAt: p && p.weekly ? p.weekly.resetsAt : null,
    };
  });
}

/** Starts or stops serving the phone page to match the setting; a window that cannot (another serves) tries again next minute. */
async function syncPhone() {
  const on = cfg().get('phone.enabled', false);
  if (!on) {
    if (phoneServer) {
      phoneServer.stop();
      log.info('phone: stopped');
    }
    phoneServer = null;
    return null;
  }
  if (!phoneServer) {
    phoneServer = new phone.PhoneServer({
      log,
      claudeCommand,
      accounts: phoneAccounts,
      sessions: phoneSessions,
      storeFile: () => path.join(dataDir(), 'phone.json'),
      mediaDir: path.join(ctx.extensionPath, 'media'),
      port: () => Number(cfg().get('phone.port', phone.DEFAULT_PORT)) || phone.DEFAULT_PORT,
      onUsage: (account, event) => {
        const a = account && accounts().find((x) => key(x) === account.key);
        if (!a) return;
        offerPlan(key(a), live.planFromEvent({ at: Date.now(), event }, planCache.get(key(a))));
        post();
      },
      onChatChanged: () => oncePerHistory().forEach((a) => schedule(a, 'history')),
    });
  }
  const st = phoneServer.status();
  // Tailscale came up after we started: listen there too.
  if (st.serving && st.reason === 'no-tailscale' && phone.tailscaleAddresses().length) phoneServer.stop();
  return phoneServer.start();
}

/** Pair Phone: turns phone access on if needed and shows a 6-digit code plus the address to open. */
async function pairPhone() {
  if (!cfg().get('phone.enabled', false)) {
    const ok = await vscode.window.showInformationMessage(
      'Phone access lets your phone run Claude chats on this laptop, on any of your accounts. It is reachable only through Tailscale (your private network) and only by a paired phone. Turn it on?',
      { modal: true },
      'Turn On'
    );
    if (ok !== 'Turn On') return;
    await cfg().update('phone.enabled', true, vscode.ConfigurationTarget.Global);
  }
  const st = (await syncPhone()) || { serving: false, reason: 'off', urls: [] };
  const port = Number(cfg().get('phone.port', phone.DEFAULT_PORT)) || phone.DEFAULT_PORT;
  const ts = phone.tailscaleAddresses();
  const code = phoneServer.pairingCode();
  const name = os.hostname().toLowerCase();
  const where = ts.length
    ? `On your phone (Tailscale on), open:\n  http://${name}:${port}\nor\n  http://${ts[0]}:${port}`
    : 'Tailscale is not running on this laptop, so the phone cannot reach it yet. Install Tailscale here and on the phone, sign in to the same account on both, then run Pair Phone again.';
  const serving = st.serving || st.reason === 'elsewhere' ? '' : `\n\nThe page could not start: ${st.reason}.`;
  const pick = await vscode.window.showInformationMessage(`Pairing code: ${code}\n\n${where}\n\nType the code on that page. It works for 10 minutes.${serving}`, { modal: true }, 'Copy Address');
  if (pick === 'Copy Address' && ts.length) await vscode.env.clipboard.writeText(`http://${name}:${port}`);
}

async function unpairPhones() {
  const ok = await vscode.window.showWarningMessage('Unpair every phone? Each one must pair again with a new code.', { modal: true }, 'Unpair');
  if (ok !== 'Unpair') return;
  const tmp =
    phoneServer ||
    new phone.PhoneServer({ log, storeFile: () => path.join(dataDir(), 'phone.json'), accounts: () => [], sessions: () => [], port: () => 0, mediaDir: '' });
  tmp.unpairAll();
  vscode.window.showInformationMessage('Every phone is unpaired.');
}

function deactivate() {
  if (phoneServer) phoneServer.stop();
}

module.exports = { activate, deactivate };
