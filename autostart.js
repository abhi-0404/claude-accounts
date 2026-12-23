// One-shot "auto-start" of a 5-hour session window. Pure logic (no VS Code), so it can be tested.
//
// Claude's 5-hour window begins with the first message after the previous one ended. If you forget, the
// window starts late and part of the week goes unused. An auto-start sends one tiny message with the
// cheapest model at the chosen time, so the window begins on schedule, and then removes itself.

const GRACE_MS = 10 * 60 * 1000; // up to this late counts as on time; later is a catch-up (and moves the next ones)
const CATCH_UP_MS = 5 * 60 * 60 * 1000; // a run missed while the PC slept is still sent on wake, up to one window late
const MAX_AHEAD_MS = 8 * 24 * 60 * 60 * 1000;
const FIVE_H = 5 * 60 * 60 * 1000;
const FIRE_DELAY_MS = 45 * 1000; // sent just after the window opens, so the previous one has surely ended
const SAME_WINDOW_MS = 5 * 60 * 1000; // two starts this close are the same window (reset times drift by seconds)

/**
 * The command line of the tiny message: the cheapest model, nothing saved to the chat list, and none of what a
 * chat normally loads (tools, connectors, skills, hooks, CLAUDE.md). That is about 600 tokens instead of 31,000.
 */
const messageArgs = () => ['-p', 'hi', '--model', 'haiku', '--no-session-persistence', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--disable-slash-commands', '--no-chrome', '--system-prompt', 'Reply with: ok'];

const same = (a, b) => a.key === b.key && Math.abs(a.start - b.start) <= SAME_WINDOW_MS;

/** Adds a schedule if it is valid and not a duplicate. Returns { list, error }. */
function add(list, item, now = Date.now()) {
  const cur = Array.isArray(list) ? list : [];
  if (!item || !item.key || !Number.isFinite(item.start)) return { list: cur, error: 'invalid' };
  if (item.start <= now) return { list: cur, error: 'past' };
  if (item.start - now > MAX_AHEAD_MS) return { list: cur, error: 'too far ahead' };
  if (cur.some((x) => same(x, item))) return { list: cur, error: null };
  const entry = item.auto ? { key: item.key, start: item.start, auto: true } : { key: item.key, start: item.start };
  return { list: [...cur, entry].sort((a, b) => a.start - b.start), error: null };
}

const remove = (list, item) => (Array.isArray(list) ? list : []).filter((x) => !same(x, item));

/** Schedules whose time has come, including ones a sleeping PC or a closed editor missed by less than a window. */
const due = (list, now = Date.now()) => (Array.isArray(list) ? list : []).filter((x) => x.start + FIRE_DELAY_MS <= now && now - x.start <= CATCH_UP_MS);

/** Schedules missed by more than a window: sending now would not start the window they were meant for. */
const missed = (list, now = Date.now()) => (Array.isArray(list) ? list : []).filter((x) => now - x.start > CATCH_UP_MS);

/** Sent later than the short grace: a catch-up after sleep, so the session starts now and not at its planned time. */
const late = (item, now = Date.now()) => now - item.start > GRACE_MS + FIRE_DELAY_MS;

/**
 * Due schedules to send: one per account, the latest (an older one of the same account is dropped, since one
 * message starts one window). Returns { send, drop }.
 */
function pickDue(list, now = Date.now()) {
  const send = [];
  const drop = [];
  for (const x of due(list, now).sort((a, b) => b.start - a.start)) (send.some((y) => y.key === x.key) ? drop : send).push(x);
  return { send: send.sort((a, b) => a.start - b.start), drop };
}

/**
 * After a late send at sentAt, the account's later schedules that fall inside the new window would find it
 * running and do nothing, leaving a gap after it. Each one moves to the end of the window before it, so the
 * windows still follow one another. Schedules already past that end stay where they are. Unlike fill(), this
 * also moves windows you ticked yourself: left in place they would find a session running and do nothing.
 * sentAt is when Claude answered; the window began on the 10-minute mark at or before it, so the end used
 * here is never before the real one (roll() moves its own entry back to the real end once Claude reports it).
 */
function reflow(list, key, sentAt) {
  let end = Math.floor(sentAt / 60000) * 60000 + FIVE_H;
  const out = normalize(list).map((x) => ({ ...x }));
  for (const x of out) {
    if (x.key !== key || x.start <= sentAt) continue;
    if (x.start < end) x.start = end;
    end = x.start + FIVE_H;
  }
  return normalize(out);
}

/** Next schedule still in the future. */
const next = (list, now = Date.now()) => (Array.isArray(list) ? list : []).filter((x) => x.start + FIRE_DELAY_MS > now).sort((a, b) => a.start - b.start)[0] || null;

/** One entry per window: starts within a few minutes of each other are the same window (the earliest is kept). */
function normalize(list) {
  const out = [];
  for (const x of (Array.isArray(list) ? list : []).filter((y) => y && y.key && Number.isFinite(y.start)).sort((a, b) => a.start - b.start)) {
    if (!out.some((y) => same(y, x))) out.push(x.auto ? { key: x.key, start: x.start, auto: true } : { key: x.key, start: x.start });
  }
  return out;
}

/**
 * Why a due schedule should not send anything, or null to go ahead. A window that is already running
 * needs no help (sending would only spend usage).
 */
function skipReason(plan, signedIn, now = Date.now(), tried = null) {
  if (!signedIn) return 'signed out';
  const s = plan && plan.session;
  const end = s && s.resetsAt ? new Date(s.resetsAt).getTime() : NaN;
  if (Number.isFinite(end) && end > now) return 'a session window is already running';
  // A message is going out right now (written before sending); one that never finished counts as not sent.
  if (tried && tried.pending && now - tried.at < PENDING_MS) return 'an auto-start is being sent right now';
  // Our own message went out less than a window ago (Claude's answer may not be read yet). The margin lets the
  // next one through on time: the window began on the 10-minute mark before the message. A check made after the
  // message that shows no running window means it did not start one, so it does not block.
  const checkedSince = Boolean(tried && plan && plan.fetchedAt > tried.at);
  if (tried && tried.ok && !checkedSince && tried.at + FIVE_H - 15 * 60 * 1000 > now) return 'an auto-start began a session window a moment ago';
  return null;
}

/** The tiny message answered, but with an error (for example a used-up limit): an Error, or null. */
function answerError(stdout) {
  try {
    const r = JSON.parse(String(stdout || '').trim().split('\n').pop());
    return r && r.is_error ? new Error(String(r.result || r.subtype || 'Claude answered with an error').slice(0, 200)) : null;
  } catch {
    return null; // not JSON: the exit code already said it went through
  }
}

/**
 * Only one VS Code window may send a given auto-start: every open window runs the scheduler, so the first
 * to create the lock file sends and the others skip. Locks older than a day are cleared.
 */
function claim(dir, item, now = Date.now()) {
  const fsx = require('fs');
  const pathx = require('path');
  try {
    fsx.mkdirSync(dir, { recursive: true });
  } catch {
    return true; // the lock folder cannot be made: better to send than to miss the window
  }
  try {
    for (const f of fsx.readdirSync(dir)) {
      if (!f.startsWith('autostart-')) continue;
      const p = pathx.join(dir, f);
      try {
        if (now - fsx.statSync(p).mtimeMs > 24 * 60 * 60 * 1000) fsx.unlinkSync(p);
      } catch {
        // another window cleared it
      }
    }
    const id = String(item.key).replace(/[^a-z0-9]/gi, '-').slice(-60);
    const minute = Math.round(item.start / 60000);
    fsx.writeFileSync(pathx.join(dir, `autostart-${id}-${minute}.lock`), String(now), { flag: 'wx' });
    return true;
  } catch (e) {
    if (e && e.code === 'EEXIST') return false;
    return true; // the lock folder is not writable: better to send than to miss the window
  }
}

// The same window: starts within half a window of each other.
const overlaps = (a, b) => a.key === b.key && Math.abs(a.start - b.start) < FIVE_H / 2;

/**
 * When an account shows a weekly alert, every window left before the reset gets an auto-start, so none is
 * missed. A window is skipped when it has passed (or starts within a minute), when one is already scheduled
 * for it, or when you unticked it (declined). Matched within half a window, not by exact time, because the
 * alert's windows shift a little each refresh while no session is running. A stray extra one costs nothing:
 * when due it sees the session already running and sends nothing (skipReason).
 * anchored: a session is running, so the windows are its real ones (they follow its end time). Then the
 * entries this function added (auto) move to the window they belong to, so a session you started yourself
 * shifts them. Without a session the windows count from "now" and drift, so nothing is moved (an entry
 * that kept moving would never come due). Entries you ticked yourself never move.
 * Returns { list, added, moved }.
 */
function fill(list, declined, key, slots, now = Date.now(), { anchored = false } = {}) {
  let cur = normalize(list);
  const no = Array.isArray(declined) ? declined : [];
  const added = [];
  let moved = 0;
  const future = (Array.isArray(slots) ? slots : []).filter((s) => s && !s.current && Number.isFinite(s.start) && s.start > now + 60 * 1000);
  if (anchored) {
    for (const x of cur) {
      if (!x.auto || x.key !== key) continue;
      const s = future.find((y) => overlaps(x, { key, start: y.start }));
      if (s && s.start !== x.start && Math.abs(s.start - x.start) > SAME_WINDOW_MS) {
        x.start = s.start;
        moved += 1;
      }
    }
    if (moved) cur = normalize(cur);
  }
  for (const s of future) {
    const item = { key, start: s.start, auto: true };
    if (cur.some((x) => overlaps(x, item)) || no.some((x) => overlaps(x, item))) continue;
    const r = add(cur, item, now);
    if (r.error) continue;
    cur = r.list;
    added.push(item);
  }
  return { list: cur, added, moved };
}

/** Schedules from another place (an editor's older own list) join the shared list, one per window, except past and unticked ones. */
function join(list, more, declined = [], now = 0) {
  let out = normalize(list);
  for (const x of normalize(more)) {
    if (x.start <= now || (declined || []).some((y) => overlaps(x, y)) || out.some((y) => overlaps(x, y))) continue;
    out = normalize([...out, x]);
  }
  return out;
}

/** Records an unticked window (so fill() leaves it alone); ticking it again forgets that. Old ones are dropped. */
function decline(declined, item, on, now = Date.now()) {
  const keep = (Array.isArray(declined) ? declined : []).filter((x) => x && x.key && Number.isFinite(x.start) && x.start > now - FIVE_H && !overlaps(x, item));
  return on ? keep : [...keep, { key: item.key, start: item.start }];
}

const RETRY_AFTER_FAIL_MS = 3 * 60 * 60 * 1000; // an account whose message Claude answered with an error is tried again after this
const RETRY_TRANSIENT_MS = 10 * 60 * 1000; // a message that could not be sent at all (no network, Claude missing, busy) is tried again sooner
const PENDING_MS = 3 * 60 * 1000; // a message being sent: younger than this it is in flight, older it never finished

/**
 * When the window of a running session ends, as far as we know: the end Claude reports, or 5 hours after our
 * last message that went through (Claude's answer may not be read yet). NaN when none is running.
 */
function windowEnd(plan, tried, now = Date.now()) {
  const s = plan && plan.session;
  const reported = s && s.resetsAt ? new Date(s.resetsAt).getTime() : NaN;
  if (Number.isFinite(reported) && reported > now) return reported; // Claude's own answer wins
  const guess = tried && tried.ok ? tried.at + FIVE_H : NaN;
  return Number.isFinite(guess) && guess > now ? guess : NaN;
}

/**
 * The usage an editor knows, kept for the background runner (agentPlans), which may have only an old copy and may
 * not ask for itself. Returns all plans; unchanged when the kept one is as new.
 */
function sharePlan(plans, key, plan) {
  const all = plans || {};
  if (!plan || !plan.fetchedAt || (all[key] && (all[key].fetchedAt || 0) >= plan.fetchedAt)) return all;
  return { ...all, [key]: { session: plan.session || null, weekly: plan.weekly || null, fetchedAt: plan.fetchedAt } };
}

/** The weekly limit is used up, so a message would only fail. */
function weeklyFull(plan, now = Date.now()) {
  const w = plan && plan.weekly;
  return Boolean(w && Number(w.percent) >= 100 && w.resetsAt && new Date(w.resetsAt).getTime() > now);
}

/**
 * "Auto-start every account": each signed-in account always has its next window scheduled, so a new
 * session starts as soon as the last one ends (or right away when none is running). One entry per
 * account at a time, filled in again after it runs. Skipped: a used-up week, a failed message less than
 * RETRY_AFTER_FAIL_MS ago, a window you unticked, and an account that already has one scheduled for it.
 * accounts: [{ key, plan, tried: { at, ok } }]. Returns { list, added }.
 */
function roll(list, accounts, declined = [], now = Date.now()) {
  let cur = normalize(list);
  const added = [];
  for (const a of Array.isArray(accounts) ? accounts : []) {
    if (!a || !a.key || weeklyFull(a.plan, now)) continue;
    const end = windowEnd(a.plan, a.tried, now);
    if (!Number.isFinite(end) && a.tried && !a.tried.ok) {
      const wait = a.tried.pending ? PENDING_MS : a.tried.transient ? RETRY_TRANSIENT_MS : RETRY_AFTER_FAIL_MS;
      if (now - a.tried.at < wait) continue;
    }
    const item = { key: a.key, start: Number.isFinite(end) ? end : now + 1000, auto: true };
    // Claude has now reported the real end: our own entry for this window moves to it (it may have been a guess).
    const own = cur.find((x) => x.auto && overlaps(x, item) && x.start > now);
    if (own && Number.isFinite(end) && Math.abs(own.start - end) > 60 * 1000 && a.plan && a.plan.session && new Date(a.plan.session.resetsAt).getTime() === end) {
      cur = normalize(cur.map((x) => (x === own ? { ...x, start: end } : x)));
      added.push({ ...own, start: end, moved: true });
      continue;
    }
    const unticked = (declined || []).some((x) => x.key === a.key && (overlaps(x, item) || (item.start >= x.start && item.start < x.start + FIVE_H)));
    if (cur.some((x) => overlaps(x, item)) || unticked) continue;
    const r = add(cur, item, now);
    if (r.error) continue;
    cur = r.list;
    added.push(item);
  }
  return { list: cur, added };
}

/** After sending, ask for usage a few times: the new window shows up on Claude's side after a short delay. */
const CONFIRM_DELAYS_MS = [5000, 20000, 60000, 180000];

/**
 * The log of auto-start messages sent from this PC, per account, for the last 7 days (they leave no transcript,
 * so attribution.js counts them as this PC's use). Returns a new log.
 */
function addSend(log, key, at, now = at) {
  const cut = now - 7 * 24 * 3600 * 1000;
  const out = {};
  for (const [k, list] of Object.entries(log || {})) {
    const kept = (Array.isArray(list) ? list : []).filter((t) => Number.isFinite(t) && t >= cut);
    if (kept.length) out[k] = kept;
  }
  out[key] = [...(out[key] || []), at].slice(-100);
  return out;
}

module.exports = { sharePlan, addSend, answerError, roll, windowEnd, weeklyFull, RETRY_AFTER_FAIL_MS, RETRY_TRANSIENT_MS, PENDING_MS, claim, CONFIRM_DELAYS_MS, FIRE_DELAY_MS, normalize, SAME_WINDOW_MS, GRACE_MS, CATCH_UP_MS, MAX_AHEAD_MS, FIVE_H, messageArgs, add, join, fill, decline, remove, due, missed, late, pickDue, reflow, next, skipReason };
