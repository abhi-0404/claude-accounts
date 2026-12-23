// The Browsers view: each Chrome browser with the Claude extension, the account it is signed in to, and the
// accounts linked to it (many to many). No model is used; browsers are looked up when the view is open.
const path = require('path');
const chromeLink = require('./chrome-link');
const helper = require('./chrome-helper');

const norm = (d) => String(d || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();

// How a linked browser of an owner that was not asked is shown, by chromeLink.ownerIdle's reason.
const NOT_ASKED = { idle: 'not checked (login idle)', soon: 'not checked (login renews soon)', empty: 'not checked (signed out)', busy: 'not checked (login being updated)' };
const notAsked = (why) => NOT_ASKED[why] || NOT_ASKED.idle;

/**
 * Rows for the view: browsers (connected, or closed but linked), each with its linked accounts. idle(dir): why an
 * owner was not asked ('' when it was, see chromeLink.ownerIdle), so its linked browsers are not called closed.
 */
function rows(found, links, accounts, holder = () => null, idle = () => '') {
  const label = (dir) => (accounts.find((a) => norm(a.dir) === norm(dir)) || { label: path.basename(dir) }).label;
  const same = (b, l) => b.deviceId === l.deviceId && norm(b.owner) === norm(l.owner);
  const out = found.map((b) => ({ ...b, connected: true }));
  for (const l of links) if (!out.some((b) => same(b, l))) out.push({ owner: l.owner, ownerLabel: label(l.owner), deviceId: l.deviceId, name: l.name, connected: false, ...(idle(l.owner) ? { idle: idle(l.owner) } : {}) });
  return out.map((b) => ({ ...b, usedBy: holder(b), links: links.filter((l) => same(b, l)).map((l) => ({ ...l, label: label(l.account) })) }));
}

/** Registers the view; its commands are returned for the extension to register. deps: vscode, log, accounts(), home(), script(). */
function register({ vscode, log, accounts, home, script, helperDir }) {
  const changed = new vscode.EventEmitter();
  let found = null;
  let problems = [];
  let loading = null;
  let idle = new Map(); // owner -> why it was not asked: asking starts Claude's bridge, which would renew an idle login
  const look = () => {
    const all = accounts();
    idle = new Map(all.map((a) => [norm(a.dir), chromeLink.ownerIdle(a.dir)]).filter(([, why]) => why));
    for (const a of all) if (idle.has(norm(a.dir))) log.info(`browsers: ${a.label} not asked: ${chromeLink.idleText(a.label, idle.get(norm(a.dir)))}`);
    loading = loading || chromeLink.allBrowsers(all.filter((a) => !idle.has(norm(a.dir)))).then((r) => {
      found = r.browsers;
      problems = r.problems;
      for (const p of problems) log.warn(`browsers: ${p}`);
    }, (e) => log.warn(`browsers: ${e.message}`)).finally(() => {
      loading = null;
    });
    return loading;
  };
  const current = () => rows(found || [], chromeLink.readLinks(home()), accounts(), (b) => chromeLink.tabUsers(home(), b.deviceId).join(', ') || null, (dir) => idle.get(norm(dir)) || '');
  const item = (label, o = {}) => Object.assign(new vscode.TreeItem(label, o.open ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None), o);

  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem: (x) => x,
    async getChildren(parent) {
      if (parent) return parent.row.links.map((l) => item(l.label, { description: 'can use it', contextValue: 'link', link: l, iconPath: new vscode.ThemeIcon('account') }));
      if (!found) await look();
      const list = current();
      if (!list.length) return [item('No browser connected', { description: 'open Chrome with the Claude extension, then refresh' })];
      return list.map((row) => item(row.name, {
        row,
        id: `${norm(row.owner)}|${row.deviceId}`,
        open: row.links.length > 0,
        contextValue: 'browser',
        description: `${row.connected ? 'connected' : row.idle ? notAsked(row.idle) : 'closed'} as ${row.ownerLabel}${row.usedBy ? `, in use by ${row.usedBy}` : ''}`,
        tooltip: `${row.name}\nExtension signed in to: ${row.ownerLabel}\nLinked accounts: ${row.links.map((l) => l.label).join(', ') || 'none'}${row.idle ? `\nNot asked: ${chromeLink.idleText(row.ownerLabel, row.idle)}.` : ''}`,
        iconPath: new vscode.ThemeIcon(row.connected ? 'globe' : 'circle-slash'),
      }));
    },
  };

  async function connect(node) {
    if (!found) await vscode.window.withProgress({ location: { viewId: 'claudeAccounts.browsers' } }, look);
    let to = node && node.row ? [node.row] : null;
    if (!to) {
      const pick = await vscode.window.showQuickPick((found || []).map((b) => ({ label: b.name, description: `signed in to ${b.ownerLabel}`, b })), { canPickMany: true, placeHolder: 'Which browsers?' });
      if (!pick || !pick.length) return;
      to = pick.map((p) => p.b);
    }
    const who = await vscode.window.showQuickPick(accounts().map((a) => ({ label: a.label, a })), { canPickMany: true, placeHolder: `Which accounts may use ${to.map((b) => b.name).join(', ')}?` });
    if (!who || !who.length) return;
    let fresh = false;
    const failed = [];
    for (const { a } of who) {
      for (const b of to) {
        try {
          fresh = chromeLink.link(home(), a, b, (x) => chromeLink.register(x, script())) || fresh;
        } catch (e) {
          failed.push(`${a.label} to ${b.name}: ${String(e.stderr || e.message).trim().split('\n')[0]}`);
        }
      }
    }
    changed.fire();
    if (failed.length) vscode.window.showWarningMessage(`Not connected: ${failed.join('; ')}`);
    else vscode.window.showInformationMessage(`Connected ${who.map((w) => w.label).join(', ')} to ${to.map((b) => b.name).join(', ')}.${fresh ? ' Reload the window once so open chats get the browser tools.' : ''}`);
  }

  /** Adding the same-window helper: everything except the click that Chrome wants from the user. */
  async function sameWindow() {
    const exe = helper.chromeExe();
    const all = exe ? helper.profiles() : [];
    if (!all.length) return vscode.window.showWarningMessage('No Chrome profile with the Claude extension was found on this computer.');
    const pick = await vscode.window.showQuickPick(all.map((p) => ({ label: p.name, description: p.added ? 'helper added' : 'helper not added yet', p })), { placeHolder: 'In which Chrome profile should Claude open its tabs in the same window?' });
    if (!pick) return undefined;
    if (pick.p.added) return vscode.window.showInformationMessage(`The helper is already added to "${pick.label}". Claude opens its tabs in the window you have open there.`);
    helper.openGuide(exe, pick.p.id, helperDir());
    return vscode.window.showInformationMessage(`A short guide opened in Chrome ("${pick.label}"). Follow its 3 steps once, and Claude opens its tabs in the window you have open.`);
  }

  return {
    sameWindow,
    disposables: [changed, vscode.window.registerTreeDataProvider('claudeAccounts.browsers', provider)],
    connect,
    refresh: () => {
      found = null;
      changed.fire();
    },
    disconnect: (node) => {
      if (!node || !node.link) return;
      chromeLink.unlink(home(), [node.link]);
      changed.fire();
    },
  };
}

module.exports = { register, rows, notAsked };
