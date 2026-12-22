// Phone access: a small web page, served from this PC, that runs Claude chats on any of your accounts.
// The phone never signs in to Claude. It pairs once with a 6-digit code and keeps a long random key;
// every chat runs here, on the laptop, with the chosen account's login folder (CLAUDE_CONFIG_DIR).
//
// Reach: the server listens only on 127.0.0.1 and on Tailscale addresses (100.64.0.0/10), never on the
// local Wi-Fi or the internet. One window serves at a time (the port is the lock); the others try again
// every minute, so closing that window hands the job to another.
//
// Pure Node (no VS Code API): the extension passes a host object in. Tested with `node --test`.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const lib = require('./lib');
const stream = require('./stream');
const shared = require('./shared');
const handoff = require('./handoff');

const DEFAULT_PORT = 8787;
const CODE_TTL_MS = 10 * 60 * 1000;
const MAX_CODE_TRIES = 5;
const IDLE_MS = 30 * 60 * 1000; // a chat nobody used for this long has its Claude process ended
const MAX_EVENTS = 4000; // events kept per chat for the page
const HISTORY_EVENTS = 300; // of an old chat, only the latest are shown
const POLL_MS = 25 * 1000; // long poll: how long a request for new events waits
const MAX_BODY = 256 * 1024;
const MAX_PROJECTS = 40;
const STOP_GRACE_MS = 3000;

// ---------- pure helpers ----------

/** True for a Tailscale address (the 100.64.0.0/10 range). */
function isTailscaleIp(ip) {
  const m = /^100\.(\d+)\.\d+\.\d+$/.exec(String(ip || ''));
  return Boolean(m) && Number(m[1]) >= 64 && Number(m[1]) <= 127;
}

/** This PC's Tailscale IPv4 addresses. */
function tailscaleAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const list of Object.values(ifaces || {})) {
    for (const a of list || []) {
      const v4 = a && (a.family === 'IPv4' || a.family === 4);
      if (v4 && !a.internal && isTailscaleIp(a.address)) out.push(a.address);
    }
  }
  return [...new Set(out)];
}

/**
 * The Host header must name this PC: one of the addresses we listen on, localhost, a Tailscale name
 * (*.ts.net) or a bare machine name (Tailscale's short name). Stops other web pages from reaching the
 * server through a look-alike domain (DNS rebinding).
 */
function hostAllowed(host, addrs = []) {
  const name = String(host || '').trim().toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!name) return false;
  if (name === 'localhost' || name === '127.0.0.1') return true;
  if (addrs.includes(name)) return true;
  if (/^[a-z0-9-]+\.[a-z0-9-]+\.ts\.net$/.test(name)) return true;
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(name);
}

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest();

/** Compares two secrets in constant time. */
function sameSecret(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(hash(a), hash(b));
}

const newKey = () => crypto.randomBytes(32).toString('base64url');
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');
const folderKey = (cwd) => lib.normalizeDir(cwd || '').toLowerCase();

/** The store kept in the shared data folder: { key, code: { hash, until, tries }, projects: { folder: accountKey } }. */
const validStore = (s) => Boolean(s) && typeof s === 'object' && !Array.isArray(s);
const emptyStore = () => ({ key: '', code: null, projects: {} });

/** A new pairing code (shown on the laptop); only its hash is saved. */
function withCode(store, code, now = Date.now()) {
  return { ...emptyStore(), ...store, code: { hash: hash(code).toString('hex'), until: now + CODE_TTL_MS, tries: 0 } };
}

/**
 * Checks a code from the phone. Returns { store, ok }: on success the code is used up and the store has a
 * key (made once, kept for every phone after that); a wrong code counts a try, and too many end the code.
 */
function tryCode(store, code, now = Date.now()) {
  const s = { ...emptyStore(), ...store };
  const c = s.code;
  if (!c || now > c.until || c.tries >= MAX_CODE_TRIES) return { store: { ...s, code: null }, ok: false };
  if (!/^\d{6}$/.test(String(code || '')) || !crypto.timingSafeEqual(hash(code), Buffer.from(c.hash, 'hex'))) {
    const tries = c.tries + 1;
    return { store: { ...s, code: tries >= MAX_CODE_TRIES ? null : { ...c, tries } }, ok: false };
  }
  return { store: { ...s, key: s.key || newKey(), code: null }, ok: true };
}

/** Projects (folders) from chats, newest first: { cwd, name, lastAt, chats }. */
function projectsFrom(sessions) {
  const byFolder = new Map();
  for (const s of sessions || []) {
    if (!s || !s.cwd) continue;
    const k = folderKey(s.cwd);
    const p = byFolder.get(k) || { cwd: s.cwd, name: path.basename(s.cwd) || s.cwd, lastAt: 0, chats: 0 };
    p.chats += 1;
    if (s.mtimeMs > p.lastAt) {
      p.lastAt = s.mtimeMs;
      p.cwd = s.cwd;
    }
    byFolder.set(k, p);
  }
  return [...byFolder.values()].sort((a, b) => b.lastAt - a.lastAt).slice(0, MAX_PROJECTS);
}

/** The chats of one folder, newest first, without duplicates (a shared history is read once per account). */
function chatsIn(sessions, cwd) {
  const k = folderKey(cwd);
  const seen = new Set();
  return (sessions || [])
    .filter((s) => s && s.cwd && folderKey(s.cwd) === k && !seen.has(s.id) && seen.add(s.id))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 50)
    .map((s) => ({ id: s.id, title: s.title, at: s.mtimeMs }));
}

/**
 * The account for a folder: the one you chose for it, while it is signed in; else the signed-in account
 * with the most weekly limit left (as the hand-off ranks them); else the first signed-in one.
 */
function pickAccount(store, cwd, candidates) {
  const list = (candidates || []).filter((c) => c.signedIn);
  const saved = store && store.projects && store.projects[folderKey(cwd)];
  if (saved && list.some((c) => c.key === saved)) return saved;
  const ranked = handoff.rank(list, '');
  if (ranked.length) return ranked[0].key;
  return list.length ? list[0].key : '';
}

/** Accounts as the page shows them (no folders or other local details). */
function publicAccounts(candidates) {
  const part = (x) => (x && x.others >= 1 ? { mine: Math.round(x.mine), others: Math.round(x.mine + x.others) - Math.round(x.mine) } : null);
  return (candidates || []).map((c) => ({
    key: c.key,
    label: c.label,
    signedIn: Boolean(c.signedIn),
    session: Number.isFinite(c.sessionPercent) ? Math.round(c.sessionPercent) : null,
    sessionResetsAt: c.sessionResetsAt || null,
    weekly: Number.isFinite(c.weeklyPercent) ? Math.round(c.weeklyPercent) : null,
    weeklyResetsAt: c.weeklyResetsAt || null,
    sessionSplit: part(c.split && c.split.session), // how much of the meter this PC used and others used (attribution.js)
    weeklySplit: part(c.split && c.split.weekly),
  }));
}

/** True when a finished turn failed because the account is out of limit. */
const limitHit = (ev) => Boolean(ev && ev.t === 'done' && !ev.ok && /limit|usage|quota|rate/i.test(ev.text || ''));

// ---------- a chat run from the phone ----------

class PhoneChat {
  constructor(server, { cwd, sessionId, title, accountKey }) {
    this.server = server;
    this.id = crypto.randomBytes(9).toString('base64url');
    this.cwd = cwd;
    this.sessionId = sessionId || '';
    this.title = title || 'New chat';
    this.accountKey = accountKey;
    this.proc = null;
    this.procAccount = null;
    this.ending = null; // a promise while an ended process still runs (see kill)
    this.busy = false;
    this.events = [];
    this.seq = 0;
    this.waiters = new Set();
    this.pending = new Map();
    this.permissions = new Map();
    this.lastUsed = Date.now();
    this.stderr = '';
  }

  get host() {
    return this.server.host;
  }

  account() {
    return (this.host.accounts() || []).find((a) => a.key === this.accountKey) || null;
  }

  push(ev) {
    this.seq += 1;
    this.events.push({ seq: this.seq, ev });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
    for (const w of this.waiters) w();
    this.waiters.clear();
  }

  /** Events after `after`; waits up to `waitMs` when there are none yet. */
  since(after, waitMs = POLL_MS) {
    const ready = () => this.events.filter((e) => e.seq > after);
    const now = ready();
    if (now.length || waitMs <= 0) return Promise.resolve(now);
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve(ready());
      };
      const timer = setTimeout(finish, waitMs);
      this.waiters.add(finish);
    });
  }

  /** The old messages of a resumed chat. */
  loadHistory() {
    if (!this.sessionId) return;
    const a = this.account();
    const file = this.transcriptFor(a) || this.anyTranscript();
    if (!file) return;
    try {
      const evs = stream.transcriptEvents(stream.parseJsonl(fs.readFileSync(file, 'utf8')));
      for (const ev of evs.slice(-HISTORY_EVENTS)) this.push(ev);
    } catch (e) {
      this.host.log.warn(`phone: could not read ${file}: ${e.message}`);
    }
  }

  transcriptFor(a) {
    return this.sessionId && a ? lib.chatFile(lib.projectsPath(a.configDir), this.sessionId) : null;
  }

  anyTranscript() {
    for (const a of this.host.accounts() || []) {
      const f = this.transcriptFor(a);
      if (f) return f;
    }
    return null;
  }

  /**
   * Claude resumes a chat only from the account's own projects folder. With a shared home every account has
   * it already; otherwise the transcript is copied over once, so the chat continues on the new account.
   */
  bringTranscript(a) {
    if (!this.sessionId || this.transcriptFor(a)) return;
    const from = this.anyTranscript();
    if (!from) return;
    const dir = path.join(lib.projectsPath(a.configDir), lib.encodeProjectPath(this.cwd));
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(from, path.join(dir, `${this.sessionId}.jsonl`), fs.constants.COPYFILE_EXCL);
      this.host.log.info(`phone: copied chat ${this.sessionId} to ${a.label}`);
    } catch (e) {
      if (e.code !== 'EEXIST') this.host.log.warn(`phone: could not copy chat to ${a.label}: ${e.message}`);
    }
  }

  ensureProcess() {
    const a = this.account();
    if (!a) throw new Error('That account is not set up any more. Pick another one.');
    if (!a.signedIn) throw new Error(`${a.label} is signed out. Sign it in on the laptop, or pick another account.`);
    const same = this.procAccount && this.procAccount.key === a.key;
    if (this.proc && (same || this.busy)) return;
    if (this.proc) this.kill();
    // A process still ending (see kill) has this chat's session open: a second one must not resume it meanwhile.
    if (this.ending) throw new Error('Claude is still ending the last run of this chat (it may be renewing the login). Send again in a few seconds.');
    this.bringTranscript(a);
    const env = { ...process.env };
    delete env[lib.ENV_KEY];
    delete env.CLAUDECODE;
    if (a.configDir) env[lib.ENV_KEY] = a.configDir;
    const args = stream.cliArgs({ resume: this.sessionId });
    const cmd = this.host.claudeCommand();
    this.host.log.info(`phone: start ${cmd} ${args.join(' ')} in ${this.cwd} (${a.label})`);
    const proc = this.server.spawn(cmd, args, { cwd: this.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.procAccount = a;
    this.stderr = '';
    const reader = new stream.LineReader();
    const mapper = new stream.EventMapper();
    proc.stdout.on('data', (d) => {
      if (this.proc !== proc) return; // being ended (see kill): it has nothing more to say here
      for (const msg of reader.push(d)) for (const ev of mapper.map(msg)) this.onEvent(ev);
    });
    proc.stderr.on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-2000);
    });
    proc.stdin.on('error', () => {});
    proc.on('error', (e) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.setBusy(false);
      this.push({ t: 'error', text: e.code === 'ENOENT' ? 'Claude Code was not found on the laptop.' : `Claude could not start: ${e.message}` });
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      for (const resolve of this.pending.values()) resolve({ error: 'Claude stopped' });
      this.pending.clear();
      if (this.busy) {
        this.setBusy(false);
        if (code && !this.stopping) this.push({ t: 'error', text: `Claude stopped (exit ${code}). ${this.stderr.trim().split('\n').slice(-3).join(' ')}`.trim() });
      }
      this.stopping = false;
    });
    this.request({ subtype: 'initialize' }).catch(() => {});
  }

  write(obj) {
    if (!this.proc) throw new Error('Claude is not running');
    this.proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  request(req) {
    const id = `ph-${crypto.randomBytes(6).toString('hex')}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, (r) => (r && r.error ? reject(new Error(r.error)) : resolve(r && r.response)));
      try {
        this.write({ type: 'control_request', request_id: id, request: req });
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  setBusy(busy) {
    this.busy = busy;
    clearTimeout(this.stopTimer);
    this.push({ t: 'busy', busy });
  }

  onEvent(ev) {
    switch (ev.t) {
      case 'control': {
        const resolve = this.pending.get(ev.requestId);
        if (resolve) {
          this.pending.delete(ev.requestId);
          resolve(ev.error ? { error: ev.error } : { response: ev.response });
        }
        return;
      }
      case 'init':
        if (ev.sessionId && ev.sessionId !== this.sessionId) {
          this.sessionId = ev.sessionId;
          this.host.onChatChanged();
        }
        break;
      case 'usage':
        this.host.onUsage(this.procAccount, ev.event);
        return;
      case 'permission':
        this.permissions.set(ev.requestId, { input: ev.input, suggestions: ev.suggestions });
        break;
      case 'permissionCancel':
        this.permissions.delete(ev.requestId);
        break;
      case 'done':
        this.setBusy(false);
        this.stopping = false;
        this.host.onChatChanged();
        if (limitHit(ev)) this.push({ ...ev, limit: true });
        else this.push(ev);
        return;
      default:
        break;
    }
    this.push(ev);
  }

  send(text) {
    text = String(text || '');
    if (!text.trim()) return;
    this.lastUsed = Date.now();
    this.ensureProcess();
    if (this.title === 'New chat') this.title = text.replace(/\s+/g, ' ').trim().slice(0, 60) || 'New chat';
    this.push({ t: 'user', text });
    this.write(stream.userMessage(text));
    this.setBusy(true);
  }

  stop() {
    this.lastUsed = Date.now();
    if (!this.proc || !this.busy) return;
    this.stopping = true;
    this.request({ subtype: 'interrupt' }).catch(() => {});
    for (const id of [...this.permissions.keys()]) this.answer(id, 'deny', 'Stopped by the user.');
    clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => {
      if (!this.busy) return;
      const stopped = () => {
        this.setBusy(false);
        this.push({ t: 'note', text: 'Stopped' });
      };
      const ending = this.kill();
      if (ending) ending.then(stopped); // busy until it has ended: it may be renewing the login
      else stopped();
    }, STOP_GRACE_MS);
  }

  answer(requestId, decision, note) {
    this.lastUsed = Date.now();
    const p = this.permissions.get(requestId);
    if (!p) return;
    this.permissions.delete(requestId);
    this.write(stream.permissionAnswer(requestId, decision, p.input, p.suggestions, note));
    this.push({ t: 'answered', requestId, decision });
  }

  /** Moves the chat to another account: takes effect now when idle, else after the reply. */
  setAccount(key) {
    this.lastUsed = Date.now();
    if (key === this.accountKey) return;
    this.accountKey = key;
    const a = this.account();
    this.push({ t: 'note', text: `Now on ${a ? a.label : key}` });
    if (this.proc && !this.busy) this.kill();
  }

  info() {
    const a = this.account();
    return { id: this.id, title: this.title, cwd: this.cwd, folder: path.basename(this.cwd), account: this.accountKey, accountLabel: a ? a.label : '', busy: this.busy, sessionId: this.sessionId };
  }

  /**
   * Ends the Claude process. Near a renewal (its token runs out within 5 minutes) it may be renewing the login, and
   * stopped halfway the account is signed out: then its input is closed and it gets a moment to end by itself
   * (lib.endGently), and this returns a promise that ends with it. Otherwise it is stopped at once and this returns null.
   */
  kill() {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return null;
    const running = proc.exitCode == null && proc.signalCode == null;
    if (running && lib.autoCheckBlock(lib.loginState(this.procAccount && this.procAccount.configDir), Date.now(), lib.RENEW_MARGIN_MS) === 'expired') {
      const ended = new Promise((resolve) => proc.once('exit', () => resolve()));
      this.ending = ended;
      ended.then(() => {
        if (this.ending === ended) this.ending = null;
      });
      lib.endGently(proc);
      return ended;
    }
    try {
      proc.stdin.end();
    } catch {
      // already closed
    }
    proc.kill();
    return null;
  }

  dispose() {
    clearTimeout(this.stopTimer);
    this.kill();
    for (const w of this.waiters) w();
    this.waiters.clear();
  }
}

// ---------- the server ----------

class PhoneServer {
  /**
   * host: { log, claudeCommand(), accounts() -> [{ key, label, configDir, signedIn, sessionPercent, ... }],
   *         sessions() -> [{ id, title, cwd, mtimeMs }], storeFile(), mediaDir, port(), onUsage, onChatChanged }
   */
  constructor(host, { spawnFn = spawn, addresses = tailscaleAddresses } = {}) {
    this.host = host;
    this.spawn = spawnFn;
    this.addresses = addresses;
    this.servers = [];
    this.chats = new Map();
    this.listening = [];
    this.reason = 'off';
  }

  // ----- store -----

  readStore() {
    try {
      return { ...emptyStore(), ...(shared.readSafe(this.host.storeFile(), validStore) || {}) };
    } catch {
      return emptyStore();
    }
  }

  updateStore(change) {
    return shared.update(this.host.storeFile(), validStore, (cur) => change({ ...emptyStore(), ...(cur || {}) }));
  }

  /** A new pairing code for the phone; valid for 10 minutes, five tries. */
  pairingCode() {
    const code = newCode();
    this.updateStore((s) => withCode(s, code));
    return code;
  }

  /** Forgets the key, so every paired phone must pair again. */
  unpairAll() {
    this.updateStore((s) => ({ ...s, key: '', code: null }));
  }

  // ----- listening -----

  /** Starts listening when nothing else on this PC does. Resolves to status(). */
  async start() {
    if (this.servers.length) return this.status();
    const port = this.host.port() || DEFAULT_PORT;
    const addrs = ['127.0.0.1', ...this.addresses()];
    const opened = [];
    for (const addr of addrs) {
      try {
        opened.push(await this.listenOn(addr, port));
      } catch (e) {
        opened.forEach((s) => s.close());
        this.reason = e.code === 'EADDRINUSE' ? 'elsewhere' : `failed: ${e.message}`;
        if (e.code !== 'EADDRINUSE') this.host.log.warn(`phone: could not listen on ${addr}:${port}: ${e.message}`);
        return this.status();
      }
    }
    this.servers = opened;
    this.listening = addrs.map((a) => `http://${a}:${port}/`);
    this.reason = addrs.length > 1 ? 'on' : 'no-tailscale';
    this.host.log.info(`phone: listening on ${this.listening.join(', ')}`);
    this.reaper = setInterval(() => this.reap(), 60 * 1000);
    return this.status();
  }

  listenOn(addr, port) {
    return new Promise((resolve, reject) => {
      const srv = http.createServer((req, res) => this.handle(req, res).catch((e) => this.fail(res, 500, e.message)));
      srv.once('error', reject);
      srv.listen(port, addr, () => {
        srv.removeListener('error', reject);
        srv.on('error', (e) => this.host.log.warn(`phone: ${e.message}`));
        resolve(srv);
      });
    });
  }

  status() {
    return { serving: this.servers.length > 0, reason: this.reason, urls: this.listening, chats: this.chats.size };
  }

  stop() {
    clearInterval(this.reaper);
    this.servers.forEach((s) => s.close());
    this.servers = [];
    this.listening = [];
    this.reason = 'off';
    for (const c of this.chats.values()) c.dispose();
    this.chats.clear();
  }

  /** Ends Claude processes of chats nobody used for a while (the chat itself stays open on the page). */
  reap(now = Date.now()) {
    for (const c of this.chats.values()) {
      if (c.proc && !c.busy && now - c.lastUsed > IDLE_MS) c.kill();
      if (!c.proc && now - c.lastUsed > 6 * IDLE_MS) {
        c.dispose();
        this.chats.delete(c.id);
      }
    }
  }

  // ----- requests -----

  fail(res, code, text) {
    if (res.headersSent) return res.end();
    this.send(res, code, { error: text });
  }

  send(res, code, body, type = 'application/json; charset=utf-8') {
    const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(code, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    });
    res.end(data);
  }

  body(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const parts = [];
      req.on('data', (d) => {
        size += d.length;
        if (size > MAX_BODY) {
          reject(new Error('too big'));
          req.destroy();
        } else parts.push(d);
      });
      req.on('end', () => {
        try {
          resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {});
        } catch {
          reject(new Error('bad JSON'));
        }
      });
      req.on('error', reject);
    });
  }

  authorized(req) {
    const key = this.readStore().key;
    return Boolean(key) && sameSecret(req.headers['x-key'], key);
  }

  async handle(req, res) {
    if (!hostAllowed(req.headers.host, this.addresses())) return this.fail(res, 403, 'Unknown host');
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;

    if (req.method === 'GET' && !p.startsWith('/api/')) return this.file(res, p);

    if (req.method === 'POST' && p === '/api/pair') {
      const { code } = await this.body(req);
      let ok = false;
      let key = '';
      this.updateStore((s) => {
        const r = tryCode(s, code);
        ok = r.ok;
        key = r.store.key;
        return r.store;
      });
      if (!ok) return this.fail(res, 401, 'That code is wrong or has expired. Make a new one on the laptop.');
      this.host.log.info('phone: a phone paired');
      return this.send(res, 200, { key });
    }

    if (!this.authorized(req)) return this.fail(res, 401, 'Not paired');

    if (req.method === 'GET' && p === '/api/state') return this.send(res, 200, this.state());
    if (req.method === 'GET' && p === '/api/chats') {
      const cwd = url.searchParams.get('cwd') || '';
      return this.send(res, 200, { chats: chatsIn(this.host.sessions(), cwd), account: pickAccount(this.readStore(), cwd, this.host.accounts()) });
    }
    if (req.method === 'GET' && p === '/api/events') {
      const chat = this.chats.get(url.searchParams.get('chat') || '');
      if (!chat) return this.fail(res, 404, 'This chat is closed. Open it again.');
      const after = Number(url.searchParams.get('after')) || 0;
      const evs = await chat.since(after, url.searchParams.get('wait') === '0' ? 0 : POLL_MS);
      return this.send(res, 200, { events: evs, chat: chat.info() });
    }
    if (req.method !== 'POST') return this.fail(res, 404, 'Not found');

    const b = await this.body(req);
    switch (p) {
      case '/api/open': {
        const cwd = String(b.cwd || '');
        if (!cwd || !fs.existsSync(cwd)) return this.fail(res, 400, 'That folder is not on the laptop any more.');
        const existing = b.sessionId && [...this.chats.values()].find((c) => c.sessionId === b.sessionId);
        if (existing) return this.send(res, 200, existing.info());
        const accountKey = pickAccount(this.readStore(), cwd, this.host.accounts());
        if (!accountKey) return this.fail(res, 400, 'No account is signed in on the laptop.');
        const known = b.sessionId ? (this.host.sessions() || []).find((s) => s.id === b.sessionId) : null;
        const chat = new PhoneChat(this, { cwd, sessionId: b.sessionId || '', title: known ? known.title : '', accountKey });
        chat.loadHistory();
        this.chats.set(chat.id, chat);
        return this.send(res, 200, chat.info());
      }
      case '/api/project-account': {
        const cwd = String(b.cwd || '');
        const key = String(b.account || '');
        if (!cwd || !(this.host.accounts() || []).some((a) => a.key === key)) return this.fail(res, 400, 'Unknown account');
        this.updateStore((s) => ({ ...s, projects: { ...s.projects, [folderKey(cwd)]: key } }));
        for (const c of this.chats.values()) if (folderKey(c.cwd) === folderKey(cwd)) c.setAccount(key);
        return this.send(res, 200, { ok: true });
      }
    }
    const chat = this.chats.get(String(b.chat || ''));
    if (!chat) return this.fail(res, 404, 'This chat is closed. Open it again.');
    try {
      switch (p) {
        case '/api/send':
          chat.send(b.text);
          break;
        case '/api/stop':
          chat.stop();
          break;
        case '/api/permission':
          chat.answer(String(b.requestId || ''), ['allow', 'always', 'deny'].includes(b.decision) ? b.decision : 'deny');
          break;
        case '/api/account':
          if (!(this.host.accounts() || []).some((a) => a.key === b.account)) return this.fail(res, 400, 'Unknown account');
          chat.setAccount(String(b.account));
          break;
        case '/api/close':
          chat.dispose();
          this.chats.delete(chat.id);
          break;
        default:
          return this.fail(res, 404, 'Not found');
      }
    } catch (e) {
      chat.push({ t: 'error', text: e.message });
      return this.fail(res, 400, e.message);
    }
    return this.send(res, 200, { ok: true, chat: chat.info() });
  }

  state() {
    const store = this.readStore();
    const accounts = this.host.accounts() || [];
    const projects = projectsFrom(this.host.sessions()).map((pr) => ({ ...pr, account: pickAccount(store, pr.cwd, accounts) }));
    const open = [...this.chats.values()].map((c) => c.info());
    return { accounts: publicAccounts(accounts), projects, open, machine: os.hostname() };
  }

  file(res, p) {
    const files = {
      '/': ['phone.html', 'text/html; charset=utf-8'],
      '/phone.js': ['phone.js', 'text/javascript; charset=utf-8'],
      '/phone.css': ['phone.css', 'text/css; charset=utf-8'],
      '/markdown.js': ['markdown.js', 'text/javascript; charset=utf-8'],
      '/manifest.json': ['phone-manifest.json', 'application/manifest+json'],
    };
    const f = files[p];
    if (!f) return this.fail(res, 404, 'Not found');
    try {
      return this.send(res, 200, fs.readFileSync(path.join(this.host.mediaDir, f[0])), f[1]);
    } catch (e) {
      return this.fail(res, 500, e.message);
    }
  }
}

module.exports = {
  PhoneServer,
  PhoneChat,
  isTailscaleIp,
  tailscaleAddresses,
  hostAllowed,
  sameSecret,
  withCode,
  tryCode,
  projectsFrom,
  chatsIn,
  pickAccount,
  publicAccounts,
  limitHit,
  folderKey,
  DEFAULT_PORT,
  MAX_CODE_TRIES,
  CODE_TTL_MS,
};
