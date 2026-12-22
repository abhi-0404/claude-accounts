// The MCP Servers view: every MCP server and whether it is connected, failed or needs authentication, per
// account, from `claude mcp list`. No model is used; the check runs when the view is opened or refreshed.
// parse, rows and summaryText are pure (no VS Code, no disk) so they can be tested; register() builds the view.
const SOURCE_ORDER = { plugin: 0, local: 1, 'claude.ai': 2 };
const STATUS_RANK = { failed: 0, auth: 1, warning: 2, unknown: 3, connected: 4 };
const PROBLEMS = ['failed', 'auth', 'warning'];

// " - <marker> <status words>" where the marker is a check mark, cross or ! (the console decides which glyph).
const STATUS_AT = /\s-\s+(?:([^\w\s]{1,3})\s*)?(Connected|Failed to connect|Failed|Needs authentication|Disconnected|Pending)/g;

/** Hides anything that looks like a secret: key-like query params and flags, user:password@ in addresses, bearer tokens, known token shapes. */
function redact(text) {
  return String(text == null ? '' : text)
    .replace(/([?&;][^=&\s#]*(?:key|token|secret|auth|pass|pwd|sig|credential)[^=&\s#]*=)[^&\s#)]*/gi, '$1***')
    .replace(/\b([\w-]*(?:key|token|secret|pass|pwd|auth)[\w-]*=)[^&\s#)]+/gi, '$1***')
    .replace(/(--?[\w-]*(?:key|token|secret|pass(?:word)?|auth)[\w-]*[=\s])\S+/gi, '$1***')
    .replace(/(\/\/)[^/\s@]+@/g, '$1***@')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer ***')
    .replace(/\b(?:hf_|ghp_|ghu_|ghr_|gho_|ghs_|github_pat_|glpat-|sk-)[A-Za-z0-9_-]{8,}/g, '***')
    .replace(/\bxox[bpas]-[A-Za-z0-9-]{8,}/g, '***')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '***');
}

const AFTER_STATUS = /^\s*$|^\s*[\u2014\u2013\u00b7-]/;

function statusOf(marker, words, rest) {
  const w = words.toLowerCase();
  if (w.startsWith('needs auth')) return 'auth';
  if (w.startsWith('failed') || w === 'disconnected') return 'failed';
  if (w === 'connected') return marker === '!' || /fail|error|time/i.test(rest) ? 'warning' : 'connected';
  return 'unknown';
}

function sourceOf(name) {
  if (name.startsWith('plugin:')) {
    const parts = name.slice(7).split(':').filter(Boolean);
    return { source: 'plugin', label: parts[parts.length - 1] || name, plugin: parts[0] || '' };
  }
  if (name.startsWith('claude.ai ')) return { source: 'claude.ai', label: name.slice(10).trim() || name, plugin: '' };
  return { source: 'local', label: name, plugin: '' };
}

/** Parses the output of `claude mcp list` into [{ name, label, source, plugin, target, status, detail }]. Never throws. */
function parse(stdout) {
  const out = [];
  for (const raw of String(stdout == null ? '' : stdout).split(/\r?\n/)) {
    try {
      const line = raw.trim();
      if (!line) continue;
      let hit = null;
      for (const m of line.matchAll(STATUS_AT)) {
        // the first status word that ends the line or is followed by a separator: a detail may hold " - " too
        if (AFTER_STATUS.test(line.slice(m.index + m[0].length))) {
          hit = m;
          break;
        }
      }
      if (!hit) continue;
      const head = line.slice(0, hit.index);
      let cut = head.indexOf(': ');
      if (cut < 0 && head.endsWith(':')) cut = head.length - 1; // no target: "claude.ai Gmail: - ! Needs authentication"
      if (cut <= 0) continue;
      const name = head.slice(0, cut).trim();
      const rest = line.slice(hit.index + hit[0].length).replace(/^[\s\u2014\u2013\u00b7|-]+/, '').trim();
      out.push({
        name,
        ...sourceOf(name),
        target: redact(head.slice(cut + 2).trim()),
        status: statusOf(hit[1], hit[2], rest),
        detail: redact(rest),
      });
    } catch (e) {
      // a line that cannot be read is skipped
    }
  }
  return out;
}

const worse = (a, b) => (STATUS_RANK[a] <= STATUS_RANK[b] ? a : b);

/**
 * results: [{ account: { key, label }, servers: [parsed] | null, error: string | null }].
 * One row per server name across accounts: { name, label, source, plugin, target, counts, checked, perAccount, worst }.
 * Problems first (failed, auth, warning), then the rest; then by source (plugin, local, claude.ai) and label.
 */
function rows(results) {
  const list = (results || []).filter((r) => r && r.account);
  const checked = list.filter((r) => Array.isArray(r.servers)).length;
  const byName = new Map();
  for (const r of list) {
    if (!Array.isArray(r.servers)) continue;
    const mine = new Map(); // a server listed twice in one account counts once, as its worse state
    for (const s of r.servers) mine.set(s.name, mine.has(s.name) ? { ...mine.get(s.name), status: worse(mine.get(s.name).status, s.status), detail: mine.get(s.name).detail || s.detail } : s);
    for (const s of mine.values()) {
      let row = byName.get(s.name);
      if (!row) {
        row = { name: s.name, label: s.label, source: s.source, plugin: s.plugin || '', target: s.target, counts: { connected: 0, failed: 0, auth: 0, warning: 0, unknown: 0 }, checked, perAccount: [], worst: 'connected' };
        byName.set(s.name, row);
      }
      row.counts[s.status] = (row.counts[s.status] || 0) + 1;
      row.worst = worse(row.worst, s.status);
      row.perAccount.push({ account: r.account.label, key: r.account.key, status: s.status, detail: s.detail || '' });
    }
  }
  const rank = (row) => (PROBLEMS.includes(row.worst) || row.worst === 'unknown' ? STATUS_RANK[row.worst] : 4);
  return [...byName.values()].sort((a, b) => rank(a) - rank(b) || (SOURCE_ORDER[a.source] ?? 9) - (SOURCE_ORDER[b.source] ?? 9) || a.label.localeCompare(b.label));
}

/** Accounts whose check itself failed: [{ account, error }]. */
const failedChecks = (results) => (results || []).filter((r) => r && r.account && !Array.isArray(r.servers)).map((r) => ({ account: r.account.label, error: r.error || 'Check failed' }));

/** One line for a row, counted against the accounts checked. */
function summaryText(row, totalAccounts) {
  const total = totalAccounts == null ? row.checked : totalAccounts;
  const c = row.counts;
  if (total <= 1) return { connected: 'connected', failed: 'failed', auth: 'needs authentication', warning: 'connected with warnings', unknown: 'unknown' }[row.worst];
  const parts = [c.connected === total ? `connected in all ${total} accounts` : `connected in ${c.connected} of ${total} accounts`];
  if (c.failed) parts.push(`${c.failed} failed`);
  if (c.auth) parts.push(`${c.auth} need${c.auth === 1 ? 's' : ''} authentication`);
  if (c.warning) parts.push(`${c.warning} with warnings`);
  if (c.unknown) parts.push(`${c.unknown} unknown`);
  return parts.join(', ');
}

/** The line shown beside a server: plugin servers name their plugin, so a plugin and a local server with one label differ. */
const describe = (row, total) => `${row.source === 'plugin' && row.plugin ? `${row.plugin} plugin, ` : ''}${summaryText(row, total)}`;

const MAX_AGE = 10 * 60 * 1000;
const str = (x) => (typeof x === 'string' ? x : '');

/** A result saved by another window: sanitised, or null when missing, damaged or older than 10 minutes. */
function readFresh(raw, t, maxAge = MAX_AGE) {
  try {
    if (!raw || typeof raw !== 'object' || !Number.isFinite(raw.at) || !Array.isArray(raw.results)) return null;
    const age = t - raw.at;
    if (age < -60000 || age > maxAge) return null;
    const results = [];
    for (const r of raw.results) {
      if (!r || !r.account || typeof r.account.label !== 'string') continue;
      const account = { key: str(r.account.key) || r.account.label, label: r.account.label };
      if (!Array.isArray(r.servers)) {
        results.push({ account, servers: null, error: redact(str(r.error)) || null });
        continue;
      }
      const servers = r.servers.filter((x) => x && typeof x.name === 'string' && typeof x.label === 'string' && Object.hasOwn(STATUS_RANK, x.status))
        .map((x) => ({ name: x.name, label: x.label, source: str(x.source) || 'local', plugin: str(x.plugin), target: redact(str(x.target)), status: x.status, detail: redact(str(x.detail)) }));
      results.push({ account, servers, error: null });
    }
    return { at: raw.at, results };
  } catch {
    return null;
  }
}

/**
 * What a `claude mcp list` run gives: { stdout, failed, error } when it printed a list (a failing server makes the
 * exit code non-zero), and an error when it printed nothing or was killed (a timeout).
 */
function lenient(err, stdout, stderr) {
  const first = String(stderr || (err && err.message) || '').trim().split('\n')[0];
  if (err && (!stdout || err.killed || err.signal)) throw new Error(first || 'claude mcp list failed');
  return { stdout, failed: Boolean(err), error: err ? first : '' };
}

/** Runs fn over items with at most `limit` at a time; results keep the order of items. */
async function pool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

const ICON = { connected: 'pass', failed: 'error', auth: 'key', warning: 'warning', unknown: 'question' };
const WORD = { connected: 'connected', failed: 'failed', auth: 'needs authentication', warning: 'connected, with a problem', unknown: 'unknown' };

const ago = (ms) => {
  const min = Math.floor(ms / 60000);
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : `${Math.floor(min / 60)} h ago`;
};

/**
 * Registers the view and returns what the extension needs: disposables, refresh, copyDetail.
 * deps: vscode, log, accounts() -> [{ key, label, dir }] (signed in), run(account) -> Promise of the stdout of
 * `claude mcp list`, or of { stdout, failed, error } when the command exited with an error but printed a list;
 * store { read(), write(data) } keeps the last result for other windows (the extension backs it with a file).
 * Nothing runs until the user asks: a window shows a result another window saved in the last 10 minutes, or a
 * "Check MCP servers" item.
 */
function register({ vscode, log, accounts, run, store = { read: () => null, write: () => {} }, now = Date.now }) {
  const VIEW = 'claudeAccounts.mcp';
  const changed = new vscode.EventEmitter();
  let cache = null; // { at, results, error? }
  let loading = null;
  let view = null;

  const item = (label, o = {}) => Object.assign(new vscode.TreeItem(label, o.open ? vscode.TreeItemCollapsibleState.Expanded : o.children ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None), o);
  const stamp = () => {
    if (!view) return;
    view.description = loading ? 'checking...' : cache ? `checked ${ago(now() - cache.at)}` : '';
  };

  async function check() {
    const list = accounts().map((a) => ({ key: a.key || a.dir, label: a.label, dir: a.dir }));
    const results = await pool(list, 2, async (a) => {
      const account = { key: a.key, label: a.label };
      try {
        const r = await run(a);
        const servers = parse(typeof r === 'string' ? r : r && r.stdout);
        if (r && typeof r === 'object' && r.failed && !servers.length) throw new Error(r.error || 'claude mcp list failed');
        return { account, servers, error: null };
      } catch (e) {
        const error = redact(e && e.message) || 'Check failed';
        log.warn(`mcp: ${a.label}: ${error}`);
        return { account, servers: null, error };
      }
    });
    return { at: now(), results };
  }

  function load() {
    if (loading) return loading;
    const job = async () => {
      try {
        cache = await check();
        try {
          store.write({ at: cache.at, results: cache.results });
        } catch (e) {
          log.warn(`mcp: result not saved: ${e.message}`);
        }
      } catch (e) {
        const error = redact(e && e.message) || 'Check failed';
        log.warn(`mcp: ${error}`);
        cache = { at: now(), results: [], error }; // keeps the view from checking again by itself
      }
    };
    loading = Promise.resolve(vscode.window.withProgress({ location: { viewId: VIEW } }, job)).finally(() => {
      loading = null;
      stamp();
      changed.fire();
    });
    stamp();
    return loading;
  }

  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem: (x) => x,
    getChildren(parent) {
      if (parent) return parent.children || [];
      stamp();
      if (!cache && loading) return [item('Checking MCP servers...', { iconPath: new vscode.ThemeIcon('loading~spin') })];
      if (!cache) {
        if (!accounts().length) return [item('No signed-in accounts', { description: 'sign in to an account first' })];
        let saved = null;
        try {
          saved = readFresh(store.read(), now());
        } catch {
          // an unreadable file counts as none
        }
        if (saved) cache = saved;
        else return [item('Check MCP servers', { description: 'press to check every account', command: { command: 'claudeAccounts.mcpRefresh', title: 'Check MCP servers' }, iconPath: new vscode.ThemeIcon('play') })];
        stamp();
      }
      if (cache.error) return [item('Could not check MCP servers', { description: cache.error, tooltip: cache.error, iconPath: new vscode.ThemeIcon('error') })];
      const results = cache.results;
      const total = results.filter((r) => Array.isArray(r.servers)).length;
      const out = [];
      const bad = failedChecks(results);
      if (bad.length) {
        out.push(item('Could not check', {
          id: 'mcpmeta|could-not-check',
          description: `${bad.length} account${bad.length === 1 ? '' : 's'}`,
          iconPath: new vscode.ThemeIcon('warning'),
          children: bad.map((b) => item(b.account, { description: b.error, tooltip: b.error, contextValue: 'mcpDetail', detail: b.error, iconPath: new vscode.ThemeIcon('error') })),
        }));
      }
      for (const row of rows(results)) {
        out.push(item(row.label, {
          id: `mcp|${row.name}`,
          description: describe(row, total),
          tooltip: [row.name, row.target, `Source: ${row.source}${row.plugin ? ` (plugin ${row.plugin})` : ''}`, ...row.perAccount.map((p) => `${p.account}: ${WORD[p.status]}${p.detail ? ` - ${p.detail}` : ''}`)].filter(Boolean).join('\n'),
          iconPath: new vscode.ThemeIcon(ICON[row.worst]),
          children: row.perAccount.map((p) => item(p.account, {
            id: `mcp|${row.name}|${p.key || p.account}`,
            description: `${WORD[p.status]}${p.detail ? `: ${p.detail}` : ''}`,
            tooltip: p.detail || WORD[p.status],
            contextValue: p.detail ? 'mcpDetail' : 'mcpAccount',
            detail: p.detail,
            iconPath: new vscode.ThemeIcon(ICON[p.status]),
          })),
        }));
      }
      if (!out.length) out.push(item('No MCP servers found', { description: 'none configured in the checked accounts' }));
      return out;
    },
  };

  // createTreeView gives the view a description ("checked 3 min ago"); without it the plain provider still works
  view = vscode.window.createTreeView ? vscode.window.createTreeView(VIEW, { treeDataProvider: provider }) : vscode.window.registerTreeDataProvider(VIEW, provider);
  const shown = view.onDidChangeVisibility ? view.onDidChangeVisibility(() => stamp()) : { dispose() {} };

  return {
    disposables: [changed, view, shown],
    refresh: () => {
      if (loading) return loading;
      cache = null;
      const done = load();
      changed.fire();
      return done;
    },
    copyDetail: (node) => node && node.detail && vscode.env.clipboard.writeText(node.detail),
  };
}

module.exports = { parse, rows, summaryText, describe, failedChecks, redact, readFresh, lenient, pool, register };
