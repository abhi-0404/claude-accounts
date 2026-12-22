// One Claude process per account at a time, for every window of every editor on this PC.
//
// Starting the Claude CLI can renew the account's login, even for `claude auth status`. The renewal key works
// once: when several windows start Claude for one account with an expired login (after the laptop wakes, for
// example), one renews it and another can be refused, and a refused renewal signs the account out. So each
// background check runs under a lock per account, and the answer is kept for the other windows. Open chats
// run Claude by themselves and take no lock.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const broker = require('./broker');
const shared = require('./shared');
const { normalizeDir } = require('./lib');

const STALE_MS = 30 * 1000;
const WAIT_MS = 2 * 60 * 1000;
const HOLD_MS = 25 * 1000; // a Claude that does not close in this time no longer keeps the lock

const idOf = (configDir) => crypto.createHash('sha256').update(normalizeDir(configDir || 'default')).digest('hex').slice(0, 16);

/**
 * Runs job for one account while no other window runs Claude for it. The locks are in a fixed folder, so
 * editors with different data folders share them. job gets { hold, child }: hold(promise, limitMs) keeps the lock
 * until the promise ends (Claude is still closing), for at most limitMs (HOLD_MS; longer for a Claude that may be
 * renewing the login, see lib.runClaude); child(process) keeps it while that process lives, even when this window
 * closes first.
 */
async function exclusive(configDir, owner, job, opts = {}) {
  const lock = await broker.acquire(`claude-${idOf(configDir)}`, { owner, staleMs: STALE_MS, pollMs: 200, maxWaitMs: WAIT_MS, ...opts });
  let until = null;
  try {
    return await job({
      hold: (p, limitMs = HOLD_MS) => {
        const limit = new Promise((r) => setTimeout(r, limitMs).unref());
        until = Promise.race([Promise.resolve(p).catch(() => {}), limit]);
      },
      child: (proc) => {
        if (proc && proc.pid) lock.note({ childPid: proc.pid });
      },
    });
  } finally {
    if (until) until.then(lock.release);
    else lock.release();
  }
}

/**
 * The answer of job, shared by every window. A kept answer is used when it is newer than maxAgeMs, or when
 * another window got it while this call waited. stamp(): what the answer depends on (the login file's time);
 * a kept answer with another stamp is not used, and a job during which it changed runs once more.
 * keep(value): false for an answer that is true for this window only. errorAgeMs: for a kept failure.
 */
async function once({ dir, configDir, kind, maxAgeMs, errorAgeMs = maxAgeMs, stamp = () => 0, keep = () => true, keepError = () => true, job, lock }) {
  const file = path.join(dir, 'checks', `${idOf(configDir)}-${kind}.json`);
  const asked = Date.now();
  const kept = () => {
    let r = null;
    try {
      r = shared.readJson(file);
    } catch {
      // busy or damaged: ask again
    }
    if (!r || typeof r.at !== 'number' || r.at > Date.now() + 1000 || r.stamp !== stamp()) return null;
    return r.at >= asked || Date.now() - r.at < (r.error ? errorAgeMs : maxAgeMs) ? r : null;
  };
  const answer = (r) => {
    if (r.error) throw new Error(r.error);
    return r.value;
  };
  const first = kept();
  if (first) return answer(first);
  return exclusive(configDir, kind, async (tools) => {
    const second = kept();
    if (second) return answer(second);
    let r;
    let steady = false;
    for (let i = 0; i < 2 && !steady; i += 1) {
      const before = stamp();
      try {
        r = { value: await job(tools) };
      } catch (e) {
        r = { error: e.message || 'failed' };
      }
      r.stamp = before;
      steady = stamp() === before;
    }
    r.at = Date.now();
    if (steady && (r.error ? keepError(r.error) : keep(r.value))) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        shared.writeAtomic(file, r);
      } catch {
        // not shared this time; this window still has its answer
      }
    }
    return answer(r);
  }, lock);
}

/** When the account's login file last changed (a sign-in, a sign-out or a renewal); 0 without one. Never opened. */
function loginChangedAt(configDir) {
  try {
    return fs.statSync(path.join(configDir || path.join(os.homedir(), '.claude'), '.credentials.json')).mtimeMs;
  } catch {
    return 0;
  }
}

/** Forgets what is kept for one account (after a sign-out). */
function forget(dir, configDir) {
  for (const kind of ['status', 'usage']) fs.rmSync(path.join(dir, 'checks', `${idOf(configDir)}-${kind}.json`), { force: true });
}

module.exports = { once, exclusive, loginChangedAt, forget, idOf };
