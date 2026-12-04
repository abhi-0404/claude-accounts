// The account list and settings, the same in every editor on this PC (VS Code, Kiro). Pure logic: each editor
// has its own settings file; a shared record holds the common values and, per editor, what that editor had when
// it last agreed ("base"). What differs from the base is what you changed there; that goes to the others.

const norm = (d) => String(d || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const plain = (list) => (Array.isArray(list) ? list : []).filter((a) => a && a.label).map((a) => ({ label: a.label, configDir: a.configDir || '' }));
const key = (a) => norm(a.configDir);

/** The common account list after this editor's changes. base null: an editor seen for the first time. */
function mergeAccounts(common, base, local) {
  const here = plain(local);
  if (!common) return here;
  if (local === undefined && base) return plain(common); // the list is missing here, which is not "all removed" ([] is)
  const all = plain(common);
  if (!base) return [...all, ...here.filter((a) => !all.some((b) => key(b) === key(a)))];
  const was = plain(base);
  if (eq(here, was)) return all;
  const removed = new Set(was.filter((a) => !here.some((b) => key(b) === key(a))).map(key));
  const added = here.filter((a) => !was.some((b) => key(b) === key(a)) && !all.some((b) => key(b) === key(a)));
  let out = all.filter((a) => !removed.has(key(a)));
  // Renamed here: the new name goes to the others.
  out = out.map((a) => {
    const mine = here.find((b) => key(b) === key(a));
    const old = was.find((b) => key(b) === key(a));
    return mine && old && mine.label !== old.label ? mine : a;
  });
  out = [...out, ...added];
  // Reordered here: this order, with accounts only the others know at the end.
  const order = (l) => l.filter((a) => was.some((b) => key(b) === key(a)) && here.some((b) => key(b) === key(a))).map(key);
  if (!eq(order(here), order(was))) {
    const at = (a) => {
      const i = here.findIndex((b) => key(b) === key(a));
      return i < 0 ? here.length : i;
    };
    out = out.map((a, i) => [a, i]).sort((x, y) => at(x[0]) - at(y[0]) || x[1] - y[1]).map(([a]) => a);
  }
  return out;
}

/** One setting: its common value after this editor's change. undefined means "not set". */
function mergeValue(common, hasCommon, base, hasBase, local) {
  if (!hasCommon) return local;
  if (!hasBase) return local === undefined ? common : common === undefined ? local : common;
  return eq(local, base) ? common : local;
}

/**
 * record: { accounts, values, bases: { editor: {accounts, values} }, pending: { editor: {accounts, values} } } as
 * stored, or null. local: { accounts, values } of this editor, read fresh. Returns { record, accounts, values,
 * agreed }: what to store and to set here. pending is what this editor is being brought to: settings that
 * already show it are not taken for a change of yours, also when it was only partly applied.
 */
function sync(record, editor, local, keys) {
  const r = record || {};
  const base = (r.bases || {})[editor];
  const pend = (r.pending || {})[editor];
  const has = (o, k) => Boolean(o) && Object.prototype.hasOwnProperty.call(o, k);
  const baseList = pend && local.accounts !== undefined && eq(plain(local.accounts), pend.accounts) ? pend.accounts : base && base.accounts;
  const accounts = mergeAccounts(r.accounts, baseList, local.accounts);
  const values = {};
  for (const k of keys) {
    const pended = pend && eq(local.values[k], pend.values[k]);
    const v = mergeValue(r.values && r.values[k] === null ? undefined : r.values && r.values[k], has(r.values, k), pended ? pend.values[k] : base && base.values && base.values[k], Boolean(base || pended), local.values[k]);
    if (v !== undefined) values[k] = v;
    else if (has(r.values, k)) values[k] = null; // was set, now the default again
  }
  const set = Object.fromEntries(keys.map((k) => [k, values[k] === null ? undefined : values[k]]));
  const agreed = local.accounts !== undefined && eq(plain(local.accounts), accounts) && keys.every((k) => eq(local.values[k], set[k]));
  const mine = { accounts, values: set };
  const pending = { ...(r.pending || {}) };
  if (agreed) delete pending[editor];
  else pending[editor] = mine;
  return { record: { accounts, values, bases: agreed ? { ...(r.bases || {}), [editor]: mine } : r.bases || {}, pending }, accounts, values: set, agreed };
}

/** VS Code's settings.json (JSON with comments and trailing commas). Throws when it cannot be parsed. */
function parseSettings(text) {
  let out = '';
  let i = 0;
  const t = text.replace(/^\uFEFF/, '');
  while (i < t.length) {
    const c = t[i];
    if (c === '"') {
      let j = i + 1;
      while (j < t.length && t[j] !== '"') j += t[j] === '\\' ? 2 : 1;
      out += t.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && t[i + 1] === '/') {
      while (i < t.length && t[i] !== '\n') i += 1;
    } else if (c === '/' && t[i + 1] === '*') {
      const end = t.indexOf('*/', i + 2);
      if (end < 0) throw new SyntaxError('open comment');
      i = end + 2;
    } else if (c === ',') {
      // a trailing comma: the next thing (past spaces and comments) closes the list
      const rest = t.slice(i + 1).match(/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*/)[0].length;
      if (!/[}\]]/.test(t[i + 1 + rest] || '')) out += c;
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  const v = JSON.parse(out);
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SyntaxError('not settings');
  return v;
}

module.exports = { sync, mergeAccounts, plain, parseSettings };
