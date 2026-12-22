// Refreshing usage: the order of a run over every account, what a failure means in plain words, the state of
// a run (for the panel) and its summary line. Pure: extension.js asks Claude, this decides and words it.

const FRESH_MS = 15 * 1000; // an account checked this recently needs no new check in a manual run
const SHOW_MS = 8 * 1000; // how long the summary line and the row marks stay after a manual run
const MAX_NAMES = 3; // names listed in a summary before "and N more"

/**
 * What a failed check means, in words for a person: { code, text, short, raw }.
 * text is a sentence for the note under the meters, short a phrase for the summary line.
 */
function friendlyReason(message) {
  const raw = String(message == null ? '' : message).trim();
  const m = raw.toLowerCase();
  const is = (code, text, short) => ({ code, text, short, raw });
  if (/rate.?limit|too many requests|\b429\b|overloaded/.test(m)) return is('rate', 'Claude is rate limiting usage checks. Try again in a minute', 'rate limited');
  // Anchored to auth words: "max tokens exceeded" is not a sign-in problem.
  if (/not (logged|signed) in|login (has )?(expired|required)|log ?in again|sign in again|unauthori[sz]ed|\b401\b|invalid_grant|authentication (failed|error|required)|(access|refresh|oauth) token.*(expired|invalid|revoked|refused)|(expired|invalid|revoked) (access|refresh|oauth) token/.test(m)) return is('signin', 'Not signed in, or the login expired', 'not signed in');
  if (/no usage numbers|has no usage/.test(m)) return is('nonumbers', 'Claude gave no usage numbers', 'Claude gave no numbers');
  if (/did not answer in time|timed out|timeout|etimedout/.test(m)) return is('timeout', 'Claude took too long to answer (timed out)', 'timed out');
  if (/could not start claude|enoent|claude stopped|claude is not running|spawn /.test(m)) return is('start', 'Could not start Claude', 'could not start Claude');
  return is('unknown', 'Unknown error', 'unknown error');
}

/** Why an account was not asked (checkUsage's `why`): the phrase after a count in the summary and the row tip. */
const NOT_ASKED = {
  expired: { short: 'idle', text: 'Idle: its login needs renewing, so it was not asked. Open it and press Renew login' },
  empty: { short: 'signed out', text: 'Signed out: its login has no tokens' },
  busy: { short: 'busy', text: 'Claude is updating its login right now, so it was not asked' },
  checking: { short: 'already checking', text: 'Already being checked' },
  gone: { short: 'unavailable', text: 'Not available (signed out or removed)' },
};
const notAskedInfo = (why) => NOT_ASKED[why] || NOT_ASKED.gone;

const seenAt = (info) => Math.max((info && info.fetchedAt) || 0, info && !info.error ? info.checkedAt || 0 : 0);

/**
 * The accounts of a run in the order to ask them: the shown account, then the one in use, then the rest by
 * oldest data first. Accounts successfully checked in the last 15 s are not asked (they count as done).
 * accounts: [{ key }]. info(key): { fetchedAt, checkedAt, error }. Returns { items: [key], skipped: [key] }.
 */
function order(accounts, { selected = '', active = '', info = () => ({}), now = Date.now(), freshMs = FRESH_MS } = {}) {
  const rank = (k) => (k === selected ? 0 : k === active ? 1 : 2);
  const items = [];
  const skipped = [];
  for (const [i, a] of accounts.entries()) {
    const inf = info(a.key) || {};
    if (freshMs > 0 && inf.checkedAt && !inf.error && now - inf.checkedAt < freshMs) skipped.push(a.key);
    else items.push({ k: a.key, i, r: rank(a.key), t: seenAt(inf) });
  }
  items.sort((x, y) => x.r - y.r || x.t - y.t || x.i - y.i);
  return { items: items.map((x) => x.k), skipped };
}

/** "3/10": how far a run is. */
const progressText = (run) => (run ? `${run.done}/${run.total}` : '');

/** "Riya, Sam and 2 more" */
function names(list) {
  if (list.length <= MAX_NAMES) return list.length > 1 ? `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}` : list[0] || '';
  return `${list.slice(0, MAX_NAMES - 1).join(', ')} and ${list.length - (MAX_NAMES - 1)} more`;
}

/**
 * The line after a manual run. total: accounts in the run, failed: [{ label, short }], notAsked: [{ short }]
 * (idle logins and the like, never started), stopped: the run was cancelled, left: accounts a stop never reached.
 */
function summaryText({ total, failed = [], notAsked = [], stopped = false, left = 0 }) {
  const ok = total - failed.length - notAsked.length - left;
  if (!failed.length && !notAsked.length && !left) return total === 1 ? '1 account refreshed' : `All ${total} accounts refreshed`;
  const byReason = new Map();
  for (const f of failed) byReason.set(f.short, [...(byReason.get(f.short) || []), f.label]);
  const bad = [...byReason].map(([short, labels]) => `${names(labels)} failed: ${short}`).join('; ');
  const counts = new Map();
  for (const n of notAsked) counts.set(n.short, (counts.get(n.short) || 0) + 1);
  const skipped = [...counts].map(([short, n]) => (short === 'already checking' ? `${n} already checking` : `${n} ${short} not asked`));
  if (left && !stopped) skipped.push(`${left} not asked`);
  const head = `${stopped ? 'Stopped. ' : ''}${ok} of ${total} refreshed${skipped.length ? `, ${skipped.join(', ')}` : ''}`;
  return bad ? `${head}. ${bad}` : head;
}

/**
 * One run over several accounts (keys only). Workers take keys with next() and report with settle(); a
 * manual run can take over an automatic one (takeOver), and stop() cancels the rest of the queue.
 */
class Run {
  constructor({ manual = false, items = [], skipped = [], partial = false, now = Date.now() } = {}) {
    this.manual = manual;
    this.partial = partial; // only some accounts (Retry failed): does not count as "every account refreshed"
    this.queue = [...items];
    this.current = new Set();
    this.ok = new Map(); // key -> when it was done
    this.failed = new Map(); // key -> friendlyReason
    this.notAsked = new Map(); // key -> why (idle login, busy, signed out...): Claude was not started for it
    this.skipped = new Set(skipped); // checked a moment ago: counts as done
    this.total = items.length + skipped.length;
    this.startedAt = now;
    this.finishedAt = 0;
    this.stopped = false;
    this.cutShort = false; // an automatic run that gave up (the panel was hidden)
    this.active = 0; // workers going
  }

  get done() {
    return this.ok.size + this.failed.size + this.notAsked.size + this.skipped.size;
  }

  /** Keys that are finished in some way (done, failed, not asked, skipped). */
  settledKeys() {
    return new Set([...this.ok.keys(), ...this.failed.keys(), ...this.notAsked.keys(), ...this.skipped]);
  }

  /** The next key to ask, or null (nothing left, or stopped). */
  next() {
    if (this.stopped) return null;
    const k = this.queue.shift();
    if (k === undefined) return null;
    this.current.add(k);
    return k;
  }

  settle(key, error, now = Date.now()) {
    this.current.delete(key);
    if (error) this.failed.set(key, friendlyReason(error));
    else this.ok.set(key, now);
  }

  /** Claude was not started for this account (why: expired, empty, busy, checking, gone). */
  skip(key, why) {
    this.current.delete(key);
    this.notAsked.set(key, why || 'gone');
  }

  stop() {
    this.stopped = true;
    this.queue = [];
  }

  /**
   * An automatic run becomes manual. What it already did stays with it (the panel shows nothing of it): the manual
   * run counts only the accounts it asks itself, the one being asked now and `items` (the rest, in the new order).
   */
  takeOver({ items = [], skipped = [], partial = false }, now = Date.now()) {
    this.manual = true;
    this.partial = partial;
    this.startedAt = now;
    this.stopped = false;
    this.cutShort = false;
    this.ok.clear();
    this.failed.clear();
    this.notAsked.clear();
    this.queue = items.filter((k) => !this.current.has(k));
    this.skipped = new Set(skipped.filter((k) => !this.current.has(k)));
    this.total = this.done + this.current.size + this.queue.length;
  }

  /** Accounts a stop never reached. */
  get left() {
    return Math.max(0, this.total - this.done - this.current.size);
  }

  /** The text of the line after the run; labelOf(key) names an account. */
  summary(labelOf = (k) => k) {
    const failed = [...this.failed].map(([k, f]) => ({ label: labelOf(k), short: f.short }));
    const notAsked = [...this.notAsked.values()].map((why) => ({ short: notAskedInfo(why).short }));
    return summaryText({ total: this.total, failed, notAsked, stopped: this.stopped, left: this.left });
  }

  /** What the panel gets (small). */
  snapshot(labelOf = (k) => k) {
    const over = Boolean(this.finishedAt);
    return {
      manual: this.manual,
      total: this.total,
      done: this.done,
      failed: [...this.failed].map(([key, f]) => ({ key, text: f.text, short: f.short, raw: f.raw })),
      notAsked: [...this.notAsked].map(([key, why]) => ({ key, why, text: notAskedInfo(why).text })),
      queue: [...this.queue],
      current: [...this.current],
      doneAt: Object.fromEntries(this.ok),
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      stopped: this.stopped,
      summary: over ? { text: this.summary(labelOf), retry: [...this.failed.keys()] } : null,
    };
  }
}

module.exports = { FRESH_MS, SHOW_MS, friendlyReason, notAskedInfo, order, progressText, summaryText, Run };
