// One local folder of data shared by every window of every editor on this PC (VS Code, Kiro, ...): the usage
// history and the few settings that must agree everywhere (auto-starts, reminders). Plain files, no VS Code.
//
// Rules: a save never replaces what another window wrote: it reads the file again under a lock, merges, and
// swaps the new file in with a rename, so a crash leaves the old file or the new one, never half of one. A
// file that cannot be parsed is set aside, not overwritten, and the last good backup is used instead. A file
// that cannot be read right now (busy) is left alone and the save is tried again later.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const LOCK_STALE_MS = 10 * 1000;
const BACKUP_MS = 24 * 60 * 60 * 1000;

/** The data folder: in the shared home when one is set, else in your user folder. */
const dataDir = (home) => (home ? path.join(home, 'claude-accounts-data') : path.join(os.homedir(), '.claude-accounts', '.data'));

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Runs a short synchronous job while holding <file>.lock. Throws when the lock stays busy. */
function locked(file, job, waitMs = 1000) {
  const lock = `${file}.lock`;
  const id = crypto.randomBytes(8).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(lock, id, { flag: 'wx' });
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' && e.code !== 'EPERM') throw e;
      try {
        // Jobs take milliseconds, so a lock this old was left by a crash.
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const aside = `${lock}.${id}`;
          fs.renameSync(lock, aside);
          try {
            // Another window took it back first and this moved its fresh lock: put that one back.
            if (Date.now() - fs.statSync(aside).mtimeMs <= LOCK_STALE_MS) fs.linkSync(aside, lock);
          } finally {
            fs.unlinkSync(aside);
          }
        }
      } catch {
        // released or taken back by another window meanwhile
      }
      if (Date.now() > until) throw new Error(`${path.basename(file)} is busy`);
      pause(15);
    }
  }
  try {
    return job();
  } finally {
    try {
      if (fs.readFileSync(lock, 'utf8') === id) fs.unlinkSync(lock);
    } catch {
      // already gone
    }
  }
}

/** Parsed contents; null when there is no file; throws when it cannot be read or parsed. */
function readJson(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  return JSON.parse(text);
}

/** Replaces a file in one step. A reader in another window can block the rename for a moment on Windows. */
function writeAtomic(file, data) {
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  for (let i = 0; ; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      if (i >= 20) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      pause(15);
    }
  }
}

/**
 * The stored data, or the backup's when the file is damaged (which is set aside first), or null when there
 * is none. Throws when the file exists but cannot be read now. valid(data) decides what counts as damaged.
 */
function readSafe(file, valid) {
  try {
    const data = readJson(file);
    if (data === null || valid(data)) {
      if (data !== null) return data;
    } else throw new SyntaxError('unexpected contents');
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    fs.renameSync(file, `${file}.damaged-${Date.now()}`);
  }
  try {
    const backup = readJson(`${file}.bak`);
    return backup && valid(backup) ? backup : null;
  } catch {
    return null;
  }
}

/** Reads, changes and saves in one go: change(current or null) returns the new data, or undefined to leave it. */
function update(file, valid, change) {
  return locked(file, () => {
    const current = readSafe(file, valid);
    const before = JSON.stringify(current);
    const next = change(current);
    if (next === undefined || JSON.stringify(next) === before) return current;
    if (current) {
      const bak = `${file}.bak`;
      let age = Infinity;
      try {
        age = Date.now() - fs.statSync(bak).mtimeMs;
      } catch {
        // no backup yet
      }
      if (age > BACKUP_MS) writeAtomic(bak, current);
    }
    writeAtomic(file, next);
    return next;
  });
}

const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

/** Small values every window agrees on: get reads the file (only when it changed), set changes one value. */
function values(file) {
  let stamp = '';
  let data = {};
  const get = (k) => {
    try {
      const st = fs.statSync(file);
      const s = `${st.mtimeMs}:${st.size}`;
      if (s !== stamp) {
        const next = readJson(file);
        if (isObject(next)) data = next;
        stamp = s;
      }
    } catch {
      // none yet, or busy: the last known values stand
    }
    return data[k];
  };
  /** change(value now) returns the new value. */
  const set = (k, change) => {
    data = update(file, isObject, (cur) => ({ ...(cur || {}), [k]: change((cur || {})[k]) })) || data;
    stamp = '';
    return data[k];
  };
  return { get, set };
}

module.exports = { dataDir, locked, readJson, readSafe, writeAtomic, update, values, isObject };
