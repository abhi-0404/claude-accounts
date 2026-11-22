// Sharing local MCP servers ("connectors" added with `claude mcp add --scope user`) across accounts.
// Pure logic (no VS Code, no disk): planning what to add where, so it can be tested.
//
// Rules: additive only (nothing is ever removed or changed); a server another account already has under the
// same name is left alone, even when its settings differ; a server is offered to each account once, so one
// you removed on purpose stays removed; login tokens are never copied (they are not in these settings);
// claude.ai connectors (Gmail, Drive...) live on Anthropic's side and are not part of this.

/** The user-level servers recorded in an account's .claude.json: { name: config }. */
function serversOf(claudeJson) {
  const m = claudeJson && typeof claudeJson === 'object' ? claudeJson.mcpServers : null;
  if (!m || typeof m !== 'object' || Array.isArray(m)) return {};
  const out = {};
  for (const [name, cfg] of Object.entries(m)) {
    if (typeof name === 'string' && name && cfg && typeof cfg === 'object' && !Array.isArray(cfg)) out[name] = cfg;
  }
  return out;
}

/**
 * accounts: [{ key, servers }] in your list order; handled: { accountKey: [serverName, ...] } offered before.
 * Returns what to add: [{ target, name, config, from }]. The first account (in list order) that has a server
 * is its source.
 */
function plan(accounts, handled = {}) {
  const sources = new Map(); // name -> { from, config }
  for (const a of accounts) for (const [name, config] of Object.entries(a.servers || {})) if (!sources.has(name)) sources.set(name, { from: a.key, config });
  const out = [];
  for (const a of accounts) {
    const have = new Set(Object.keys(a.servers || {}));
    const done = new Set((handled && handled[a.key]) || []);
    for (const [name, src] of sources) {
      if (have.has(name) || done.has(name)) continue;
      out.push({ target: a.key, name, config: src.config, from: src.from });
    }
  }
  return out;
}

/** The command line that adds one server for an account (Claude does the writing). */
const addArgs = (name, config) => ['mcp', 'add-json', '--scope', 'user', name, JSON.stringify(config)];

/** Server names are used as arguments and in messages: keep to what Claude itself accepts. */
const validName = (name) => /^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,63}$/.test(name);

/** What was offered: handled plus the names just added or found present, for each account. */
function remember(handled, accounts, added) {
  const next = { ...(handled || {}) };
  for (const a of accounts) {
    const set = new Set(next[a.key] || []);
    for (const name of Object.keys(a.servers || {})) set.add(name);
    next[a.key] = [...set];
  }
  for (const x of added) next[x.target] = [...new Set([...(next[x.target] || []), x.name])];
  return next;
}

module.exports = { serversOf, plan, addArgs, validName, remember };
