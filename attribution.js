// Who used an account's quota: this PC or someone else. Anthropic gives no per-device breakdown, so each
// increase in a usage meter is attributed by timing: if Claude Code ran on this PC for that account
// while the number went up, the increase is "mine", otherwise it belongs to others (another device, the
// web app, a teammate sharing the login). Pure functions plus one small disk scanner; no VS Code APIs.
const fs = require('fs');
const path = require('path');

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SESSION_MS = 5 * HOUR;
const WEEK_MS = 7 * DAY;
const RETAIN_MS = 14 * DAY; // local activity is kept this long: this week and last week can be split
const GRACE_MS = 2 * MINUTE; // usage numbers lag the reply that caused them
const SAME_SESSION = 15 * MINUTE; // as history.js: the same reset time arrives a little different
const SAME_WEEK = HOUR;
const MIN_SHOWN = 1; // others below this many points: no split is shown

const round1 = (n) => Math.round(n * 10) / 10;

/** True when a sorted list of times has one in (from, to]. */
function anyIn(sorted, from, to) {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] <= from) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo] <= to;
}

/**
 * Splits a window's usage into what this PC used and what others used.
 * @param {{t:number, pct:number}[]} samples  readings inside the window, in time order
 * @param {number} windowStart  when the window began (ms)
 * @param {number[]} activity  sorted times (ms) of this PC's Claude Code replies for the account
 * @param {number} now  ms
 * @param {{grace?:number, latest?:number}} [opts]  latest: the percent shown now (when newer than the samples)
 * @returns {{mine:number, others:number, estimated:true}}  percentage points; mine + others is the latest percent
 */
function split(samples, windowStart, activity, now = Date.now(), opts = {}) {
  const grace = opts.grace == null ? GRACE_MS : opts.grace;
  const list = (samples || []).filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.pct)).sort((a, b) => a.t - b.t);
  const acts = activity || [];
  const points = [{ t: windowStart, pct: 0, seen: 0 }, ...list.filter((s) => s.t >= windowStart)];
  const last = points[points.length - 1];
  if (Number.isFinite(opts.latest) && opts.latest !== last.pct && points.length > 1) points.push({ t: Math.max(now, last.t), pct: opts.latest });
  let mine = 0;
  let others = 0;
  for (let i = 1; i < points.length; i += 1) {
    const delta = points[i].pct - points[i - 1].pct;
    if (!(delta > 0)) continue; // a drop (limit raised, window rolled) restarts nothing
    // The rise happened after the old number was last seen (history.js keeps that as `seen`): the reply that
    // produced the old number must not count again. Only the far side has a grace, for the reading's lag.
    const from = Math.min(Math.max(points[i - 1].t, points[i - 1].seen || 0), points[i].t);
    if (anyIn(acts, from, points[i].t + grace)) mine += delta;
    else others += delta;
  }
  const latest = Number.isFinite(opts.latest) ? opts.latest : points[points.length - 1].pct;
  const total = mine + others;
  if (!(latest > 0) || !(total > 0)) return { mine: 0, others: 0, estimated: true };
  // Drops make the raw sum differ from the number shown: scale so the two parts add up to it.
  const m = round1((mine / total) * latest);
  return { mine: m, others: round1(latest - m), estimated: true };
}

/** Samples of one window out of an account's history: matching reset time, with a number. Order does not matter. */
function windowSamples(samples, endKey, valueKey, end, tolerance, since) {
  const out = [];
  for (let i = (samples || []).length - 1; i >= 0; i -= 1) {
    const x = samples[i];
    if (x.at < since) continue; // not break: a sample out of order must not cut the window short
    if (x[endKey] != null && Math.abs(x[endKey] - end) <= tolerance && Number.isFinite(x[valueKey])) out.push({ t: x.at, pct: x[valueKey], seen: x.seen || 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/** One sorted list per account id out of several { id: [times] } maps (the same id can sit in several history folders). */
function mergeActivity(maps, extra) {
  const out = {};
  for (const m of [...(maps || []), extra || {}]) {
    for (const [id, list] of Object.entries(m || {})) {
      if (!Array.isArray(list) || !list.length) continue;
      out[id] = out[id] ? out[id].concat(list) : list.slice();
    }
  }
  for (const list of Object.values(out)) list.sort((a, b) => a - b);
  return out;
}

/**
 * Both splits for one account, or null parts when unknown or when others used less than a point.
 * @param {{samples:object[]}} acc  the account's usage history (history.js)
 * @param {{session?:object, weekly?:object}} plan  current limits ({percent, resetsAt})
 * @param {number[]} activity  sorted times of this PC's replies for the account
 */
function accountSplit(acc, plan, activity, now = Date.now()) {
  const one = (limit, endKey, valueKey, length, tolerance) => {
    if (!limit || !limit.resetsAt || !acc || !Array.isArray(acc.samples)) return null;
    const end = Date.parse(limit.resetsAt);
    if (!Number.isFinite(end)) return null;
    const start = end - length;
    const samples = windowSamples(acc.samples, endKey, valueKey, end, tolerance, start);
    if (!samples.length) return null;
    const r = split(samples, start, activity || [], now, { latest: Number(limit.percent) });
    return r.others >= MIN_SHOWN ? { mine: r.mine, others: r.others } : null;
  };
  const session = one(plan && plan.session, 'se', 's', SESSION_MS, SAME_SESSION);
  const weekly = one(plan && plan.weekly, 'we', 'w', WEEK_MS, SAME_WEEK);
  return session || weekly ? { session, weekly } : null;
}

// ---------- the history chart: who used each session, who raised the weekly line ----------

/** A sorted copy without repeated values. */
function uniqueSorted(list) {
  const out = [];
  for (const t of list.slice().sort((a, b) => a - b)) if (out[out.length - 1] !== t) out.push(t);
  return out;
}

/** Index of the first sample with `at` >= t (samples sorted by at). */
function lowerBound(list, t) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Per-session split and weekly rise owners for the chart, only where local activity is known (since coverFrom).
 * @param {{samples:object[]}} acc  the account's usage history (history.js)
 * @param {{start:number, end:number, peak:number}[]} slots  the 5-hour sessions the chart shows
 * @param {number[]} activity  sorted reply times of this PC for the account
 * @param {number} coverFrom  activity is known from here on; nothing earlier is split
 * @returns {{from:number, slots:number[][], rises:number[], mine:number[]}|null}
 *   slots: [start, mine, others] in points; rises: times where the weekly number rose by others' use; mine: times it rose by this PC's use.
 *   null when others used nothing in the covered part (the chart then looks as without a split).
 */
function chartSplit(acc, slots, activity, now, coverFrom) {
  if (!acc || !Array.isArray(acc.samples)) return null;
  // Samples back to a week before the covered range: the weekly state is seeded from them without judging them.
  const recent = [];
  for (let i = acc.samples.length - 1; i >= 0; i -= 1) {
    const x = acc.samples[i];
    if (x.at < coverFrom - WEEK_MS - 2 * DAY) break; // samples are stored in time order; the slack covers a few out of place
    if (x.at >= coverFrom - WEEK_MS - HOUR) recent.push(x);
  }
  recent.sort((a, b) => a.at - b.at);
  const out = { from: coverFrom, slots: [], rises: [], mine: [] };
  let anyOthers = false;
  for (const q of slots || []) {
    if (!(q.start >= coverFrom) || !(q.peak > 0)) continue;
    const list = [];
    for (let i = lowerBound(recent, q.start); i < recent.length && recent[i].at <= q.end; i += 1) {
      const x = recent[i];
      if (x.se != null && Math.abs(x.se - q.end) <= SAME_SESSION && Number.isFinite(x.s)) list.push({ t: x.at, pct: x.s, seen: x.seen || 0 });
    }
    if (!list.length) continue;
    const r = split(list, q.start, activity, Math.min(now, q.end), { latest: q.peak });
    if (!(r.mine + r.others > 0)) continue;
    out.slots.push([q.start, r.mine, r.others]);
    if (r.others >= MIN_SHOWN) anyOthers = true;
  }
  // The weekly number: each rise is judged from the previous sample of the same week (see split()). Values are
  // lifted to the highest so far in their week, as history.series does, so a late lower report is no rise.
  // `rises` are the ones nobody local caused, `mine` the ones this PC caused; others are not judged.
  const state = new Map(); // weekly reset time -> { w, t, seen } of the last sample
  for (const x of recent) {
    if (!Number.isFinite(x.w)) continue;
    const k = x.we == null ? 'none' : x.we;
    const prev = state.get(k);
    const w = Math.max(prev ? prev.w : 0, x.w);
    if (w > (prev ? prev.w : 0) && x.at >= coverFrom) {
      const base = prev ? Math.max(prev.t, prev.seen) : x.we != null ? x.we - WEEK_MS : NaN; // first sample of a week: from its start
      const from = Math.min(base, x.at);
      if (Number.isFinite(from) && from >= coverFrom) {
        if (anyIn(activity || [], from, x.at + GRACE_MS)) out.mine.push(x.at);
        else {
          out.rises.push(x.at);
          anyOthers = true;
        }
      }
    }
    state.set(k, { w, t: x.at, seen: x.seen || 0 });
  }
  return anyOthers ? out : null;
}

// ---------- local activity (Claude Code transcripts) ----------

const UUID = /"accountUuid":"([0-9a-f-]{8,})"/i;
const STAMP = /"timestamp":"([^"]+)"/;

/**
 * Reads one transcript line. A session-owner line says whose turn follows; an assistant line is a reply of
 * that account. Returns the owner after the line and, for a reply, its time (ms).
 */
function parseLine(line, owner) {
  if (line.includes('"session-owner"')) {
    const m = UUID.exec(line);
    return m ? { owner: m[1].toLowerCase(), at: null } : { owner, at: null };
  }
  if (owner && line.includes('"type":"assistant"')) {
    const m = STAMP.exec(line);
    const at = m ? Date.parse(m[1]) : NaN;
    if (Number.isFinite(at)) return { owner, at };
  }
  return { owner, at: null };
}

/** Feeds text lines through parseLine. state: { owner, hits: [[uuid, ms]] }; a trailing partial line is not read. */
function parseText(text, state, sinceMs = 0) {
  const lines = text.split('\n');
  for (const line of lines) {
    if (!line) continue;
    const r = parseLine(line, state.owner);
    state.owner = r.owner;
    if (r.at == null || r.at < sinceMs) continue;
    // One time per minute (rounded down): a busy turn writes many lines, and a minute is fine for the split.
    const minute = Math.floor(r.at / MINUTE) * MINUTE;
    const last = state.hits[state.hits.length - 1];
    if (!last || last[0] !== r.owner || last[1] !== minute) state.hits.push([r.owner, minute]);
  }
  return state;
}

const CHUNK = 1024 * 1024;

/**
 * Reads a file from `state.offset` in chunks, up to the last complete line, into state.hits.
 * Memory stays at one chunk plus the longest line.
 */
async function readFrom(file, state, size, sinceMs) {
  const fh = await fs.promises.open(file, 'r');
  try {
    let carry = Buffer.alloc(0);
    let pos = state.offset;
    const buf = Buffer.alloc(CHUNK);
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : Buffer.from(buf.subarray(0, bytesRead));
      const nl = data.lastIndexOf(0x0a);
      if (nl < 0) {
        carry = data;
        continue;
      }
      parseText(data.subarray(0, nl).toString('utf8'), state, sinceMs);
      state.offset = pos - (data.length - nl - 1);
      carry = data.subarray(nl + 1);
    }
  } finally {
    await fh.close();
  }
}

/**
 * Transcripts modified in the last `sinceMs` window: <root>/<project>/<chat>.jsonl, and the helper agents of a chat,
 * <root>/<project>/<chat>/subagents/*.jsonl (marked with `parent`, the chat file whose account they work for).
 */
async function listRecent(root, sinceMs) {
  const out = [];
  let projects = [];
  try {
    projects = await fs.promises.readdir(root);
  } catch {
    return out;
  }
  for (const p of projects) {
    let names;
    try {
      names = await fs.promises.readdir(path.join(root, p));
    } catch {
      continue; // a file, or unreadable
    }
    const recentChats = new Set();
    for (const n of names) {
      if (!n.endsWith('.jsonl')) continue;
      const file = path.join(root, p, n);
      try {
        const st = await fs.promises.stat(file);
        if (st.isFile() && st.mtimeMs >= sinceMs) {
          out.push({ file, size: st.size, mtimeMs: st.mtimeMs });
          recentChats.add(n.slice(0, -'.jsonl'.length));
        }
      } catch {
        // gone while listing
      }
    }
    for (const chat of recentChats) {
      const dir = path.join(root, p, chat, 'subagents');
      let subs;
      try {
        subs = await fs.promises.readdir(dir);
      } catch {
        continue; // this chat started no helper agents
      }
      for (const n of subs) {
        if (!n.endsWith('.jsonl')) continue;
        const file = path.join(dir, n);
        try {
          const st = await fs.promises.stat(file);
          if (st.isFile() && st.mtimeMs >= sinceMs) out.push({ file, size: st.size, mtimeMs: st.mtimeMs, parent: path.join(root, p, `${chat}.jsonl`) });
        } catch {
          // gone while listing
        }
      }
    }
  }
  return out;
}

/** Remembers what each file held, so an unchanged file costs one stat and a grown one only its new lines. */
class ActivityScanner {
  constructor() {
    this.files = new Map(); // file -> { size, mtimeMs, offset, owner, hits: [[uuid, ms]] }
    this.dirty = false; // something changed since the last dump()
  }

  /**
   * Reply times per account id for the last 14 days: { uuid: [ms, ...] } sorted.
   * Helper agents have no session-owner lines: their replies go to the account the chat's file names now.
   * @param {string} root  the projects folder
   * @param {{cancelled?: () => boolean}} [opts]  stops between files when cancelled() is true
   */
  async scan(root, now = Date.now(), opts = {}) {
    const sinceMs = now - RETAIN_MS;
    const listed = await listRecent(root, sinceMs);
    const seen = new Set(listed.map((f) => f.file));
    // Chats first: a helper agent takes its owner from its chat's file.
    const order = [...listed.filter((f) => !f.parent), ...listed.filter((f) => f.parent)];
    for (const f of order) {
      if (opts.cancelled && opts.cancelled()) break;
      let c = this.files.get(f.file);
      if (c && c.size === f.size && c.mtimeMs === f.mtimeMs) continue;
      if (!c || f.size < c.size) c = { size: 0, mtimeMs: 0, offset: 0, owner: '', hits: [] }; // new, or rewritten
      if (f.parent) {
        const parent = this.files.get(f.parent);
        if (!parent || !parent.owner) continue; // whose helper agent this is is not known (yet)
        c.owner = parent.owner;
      }
      try {
        await readFrom(f.file, c, f.size, sinceMs);
        c.size = f.size;
        c.mtimeMs = f.mtimeMs;
        this.files.set(f.file, c);
        this.dirty = true;
      } catch {
        this.files.delete(f.file); // unreadable now: tried again next time
      }
    }
    if (!(opts.cancelled && opts.cancelled())) {
      for (const file of [...this.files.keys()]) {
        if (!seen.has(file)) {
          this.files.delete(file);
          this.dirty = true;
        }
      }
    }
    return this.activity(now);
  }

  /** Reply times per account id from what is remembered (last 14 days), one time per minute. */
  activity(now = Date.now()) {
    const sinceMs = now - RETAIN_MS;
    const byAccount = {};
    for (const c of this.files.values()) {
      c.hits = c.hits.filter((h) => h[1] >= sinceMs);
      for (const [uuid, at] of c.hits) (byAccount[uuid] = byAccount[uuid] || []).push(at);
    }
    for (const [uuid, list] of Object.entries(byAccount)) byAccount[uuid] = uniqueSorted(list);
    return byAccount;
  }

  /** What is remembered, as plain data for a file (hits grouped by account to keep it small). */
  dump(now = Date.now()) {
    const sinceMs = now - RETAIN_MS;
    const files = {};
    for (const [file, c] of this.files) {
      const hits = {};
      for (const [uuid, at] of c.hits) if (at >= sinceMs) (hits[uuid] = hits[uuid] || []).push(at);
      for (const uuid of Object.keys(hits)) hits[uuid] = uniqueSorted(hits[uuid]);
      files[file] = { size: c.size, mtimeMs: c.mtimeMs, offset: c.offset, owner: c.owner, hits };
    }
    this.dirty = false;
    return { files };
  }

  /** Restores a dump(); anything malformed is ignored (the files are simply read again). */
  load(data) {
    const files = data && typeof data === 'object' && data.files && typeof data.files === 'object' ? data.files : {};
    for (const [file, c] of Object.entries(files)) {
      if (!c || ![c.size, c.mtimeMs, c.offset].every((n) => Number.isFinite(n) && n >= 0) || c.offset > c.size || typeof c.owner !== 'string') continue;
      const hits = [];
      let ok = Boolean(c.hits) && typeof c.hits === 'object';
      for (const [uuid, list] of ok ? Object.entries(c.hits) : []) {
        if (!Array.isArray(list) || !list.every((n) => Number.isFinite(n))) ok = false;
        else for (const at of list) hits.push([uuid, at]);
      }
      if (ok) this.files.set(file, { size: c.size, mtimeMs: c.mtimeMs, offset: c.offset, owner: c.owner, hits });
    }
  }
}

module.exports = {
  split,
  chartSplit,
  RETAIN_MS,
  mergeActivity,
  accountSplit,
  windowSamples,
  anyIn,
  parseLine,
  parseText,
  ActivityScanner,
  GRACE_MS,
  MIN_SHOWN,
};
