// A lock and a first-in, first-out queue for one scarce resource (for example a Chrome profile), shared by
// every process on this PC. Plain files, no VS Code, so the browser tool server and the panel both use it.
//
// Layout: <dir>/<name>/lock.json is held by whoever is working; <dir>/<name>/queue/<id>.json is one ticket
// per waiter, served in id order (ids start with the time). Holder and waiters touch their file every few
// seconds. A file is taken back when its process (and the holder's work process, childPid) has gone, or
// when nobody touched it for staleMs; while one of those processes is alive on this PC, only a much longer
// silence (LIVE_STALE_FACTOR x staleMs, in case its pid was reused) counts. So a crash never blocks the
// queue for long, and a laptop waking from sleep does not lose a lock that is still in use.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const DEFAULT_DIR = path.join(os.homedir(), '.claude-accounts', 'locks');
const LIVE_STALE_FACTOR = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Lock names become folder names: keep them short and plain. */
const safeName = (name) => String(name || 'default').toLowerCase().replace(/[^a-z0-9_.-]/g, '_').slice(0, 40) || 'default';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, owned by someone else
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Whether a lock or ticket file (with its parsed data) is stale. */
function staleData(file, data, staleMs, now = Date.now()) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return false; // already gone
  }
  const age = now - st.mtimeMs;
  if (data && data.host === os.hostname() && Number.isInteger(data.pid)) {
    const alive = pidAlive(data.pid) || pidAlive(data.childPid);
    return alive ? age > staleMs * LIVE_STALE_FACTOR : true;
  }
  return age > staleMs;
}

const isStale = (file, staleMs, now = Date.now()) => staleData(file, readJson(file), staleMs, now);

const touch = (file) => {
  try {
    const t = new Date();
    fs.utimesSync(file, t, t);
  } catch {
    // gone: the next loop notices
  }
};

const unlink = (file) => {
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
};

/**
 * Takes back a stale lock without ever deleting a live one: the file is renamed aside first (atomic), and
 * removed only if it is still the same stale lock; if a fresh lock was grabbed in between, it is put back.
 */
function clearStaleLock(lockFile, staleMs) {
  const seen = readJson(lockFile);
  if (!staleData(lockFile, seen, staleMs)) return;
  const aside = `${lockFile}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.stale`;
  try {
    fs.renameSync(lockFile, aside);
  } catch {
    return; // someone else moved it
  }
  const got = readJson(aside);
  if (!seen || !got || got.id === seen.id) return unlink(aside);
  try {
    fs.linkSync(aside, lockFile); // a fresh lock: put it back, unless yet another one exists
  } catch {
    // another lock is in place already; the one moved aside is lost, its holder sees that on release
  }
  unlink(aside);
}

/** Who holds a lock file and its last touch, and whether the holder's process (or its work process) runs here. */
function lockLook(file) {
  const data = readJson(file);
  let touched = 0;
  try {
    touched = fs.statSync(file).mtimeMs;
  } catch {
    // gone
  }
  return { key: `${data && data.id}|${touched}`, alive: Boolean(data && data.host === os.hostname() && (pidAlive(data.pid) || pidAlive(data.childPid))) };
}

function paths(dir, name) {
  const base = path.join(dir || DEFAULT_DIR, safeName(name));
  return { base, queue: path.join(base, 'queue'), lock: path.join(base, 'lock.json') };
}

/** Live tickets in serving order. clean: remove stale ones (a waiter rewrites its ticket if it was wrong). */
function liveTickets(queueDir, staleMs, clean = true) {
  let names = [];
  try {
    names = fs.readdirSync(queueDir).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names.sort()) {
    const f = path.join(queueDir, n);
    if (isStale(f, staleMs)) {
      if (clean) unlink(f);
    } else out.push(n.slice(0, -5));
  }
  return out;
}

/**
 * Who holds the lock and who waits: { holder: {owner, task, since, ...} | null, queue: [{owner, task, at}] }.
 * Read-only: stale files are left for the waiters to clear.
 */
function status(name, { dir, staleMs = 60000 } = {}) {
  const p = paths(dir, name);
  let holder = null;
  if (fs.existsSync(p.lock) && !isStale(p.lock, staleMs)) holder = readJson(p.lock) || { owner: '?', task: '' };
  const queue = liveTickets(p.queue, staleMs, false).map((id) => readJson(path.join(p.queue, id + '.json')) || { id });
  return { holder, queue };
}

/**
 * Waits for the lock, then holds it until release() is called.
 * opts: owner (who asks, shown to others), task (short text), staleMs, beatMs, pollMs, maxWaitMs,
 * onWait({ ahead, holder }) called when the wait changes, signal (AbortSignal) to give up.
 * Resolves { release, note(extra), waitedMs }: note adds fields to the lock (for example childPid, so the
 * lock stays held while that process lives). Rejects with code 'BUSY' after maxWaitMs, 'ABORTED' on signal.
 */
async function acquire(name, opts = {}) {
  const { dir, owner = 'unknown', task = '', staleMs = 60000, beatMs = 5000, pollMs = 500, maxWaitMs = 15 * 60000, onWait, signal } = opts;
  const p = paths(dir, name);
  fs.mkdirSync(p.queue, { recursive: true });
  const id = `${String(Date.now()).padStart(15, '0')}-${String(process.pid).padStart(7, '0')}-${crypto.randomBytes(4).toString('hex')}`;
  const ticket = path.join(p.queue, id + '.json');
  const me = { id, owner, task: String(task).slice(0, 200), pid: process.pid, host: os.hostname() };
  const writeTicket = () => fs.writeFileSync(ticket, JSON.stringify({ ...me, at: new Date().toISOString() }));
  writeTicket();
  let beatFile = ticket;
  const beat = setInterval(() => touch(beatFile), beatMs);
  if (beat.unref) beat.unref();
  let waited = 0; // without the time this PC slept
  let lastLook = Date.now();
  let silent = { key: '', ms: 0 }; // how long this waiter has watched a running holder not touch its lock
  let lastKey = '';
  const giveUp = (code, message) => {
    clearInterval(beat);
    unlink(ticket);
    const e = new Error(message);
    e.code = code;
    return e;
  };
  for (;;) {
    const step = Math.min(Date.now() - lastLook, pollMs * 5);
    lastLook = Date.now();
    waited += step;
    if (signal && signal.aborted) throw giveUp('ABORTED', 'cancelled while waiting');
    const queue = liveTickets(p.queue, staleMs);
    let pos = queue.indexOf(id);
    if (pos === -1) {
      // Someone took our ticket as stale (this process was paused): put it back, same place in line.
      writeTicket();
      pos = liveTickets(p.queue, staleMs).indexOf(id);
    }
    if (pos === 0) {
      if (fs.existsSync(p.lock)) {
        // After a sleep every lock looks old. One whose process runs is taken back only when it stays silent
        // while watched, so a holder that just woke up has time to touch it.
        const seen = lockLook(p.lock);
        silent = { key: seen.key, ms: seen.key === silent.key ? silent.ms + step : 0 };
        if (!seen.alive || silent.ms > beatMs * 2) clearStaleLock(p.lock, staleMs);
      }
      try {
        const fd = fs.openSync(p.lock, 'wx'); // atomic: only one process can create it
        const data = { ...me, since: new Date().toISOString() };
        fs.writeSync(fd, JSON.stringify(data));
        fs.closeSync(fd);
        beatFile = p.lock;
        unlink(ticket);
        return { release: releaser(p.lock, id, beat), note: noter(p.lock, id, data), waitedMs: waited };
      } catch (e) {
        if (e.code !== 'EEXIST') throw giveUp('ERROR', `could not take the lock: ${e.message}`);
      }
    }
    const holder = readJson(p.lock);
    const ahead = Math.max(pos, 0) + (holder ? 1 : 0);
    const key = `${ahead}|${holder && holder.id}`;
    if (key !== lastKey && onWait) {
      lastKey = key;
      try {
        onWait({ ahead, holder });
      } catch {
        // a reporting error never breaks the wait
      }
    }
    if (waited > maxWaitMs) throw giveUp('BUSY', `still busy after ${Math.round(maxWaitMs / 1000)}s`);
    await sleep(pollMs);
  }
}

function noter(lockFile, id, data) {
  return (extra) => {
    const cur = readJson(lockFile);
    if (!cur || cur.id !== id) return; // no longer ours
    Object.assign(data, extra);
    try {
      fs.writeFileSync(lockFile, JSON.stringify(data));
    } catch {
      // the heartbeat keeps the lock; the note is only a help
    }
  };
}

function releaser(lockFile, id, beat) {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    clearInterval(beat);
    const tryNow = (left) => {
      const cur = readJson(lockFile);
      if (cur && cur.id === id) unlink(lockFile); // never remove a lock someone else took over
      if (left && fs.existsSync(lockFile) && (!cur || cur.id === id)) setTimeout(() => tryNow(left - 1), 100); // busy: again
    };
    tryNow(10);
  };
}

module.exports = { acquire, status, safeName, isStale, pidAlive, clearStaleLock, DEFAULT_DIR, LIVE_STALE_FACTOR };
