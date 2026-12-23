// Background auto-start runner: plain Node, no VS Code. Windows Task Scheduler starts it every few minutes (see
// bgtask.js), so each account's next 5-hour window begins on time even when no editor is open.
//
// It does what the editor's own scheduler does (autostart.js has the rules, the shared state.json holds the
// list) and shares its locks, so an open editor and this runner never send the same message twice:
//   node agent.js --data <dataDir> [--dry-run] [--no-fetch] [--claude <path>]
// --dry-run prints every decision and a summary per account, and changes nothing: no state written, no lock
// taken, no message sent.
const fs = require('fs');
const os = require('os');
const path = require('path');
const autostart = require('./autostart');
const lib = require('./lib');

const MIN = 60 * 1000;
const LOCK_STALE_MS = 10 * MIN; // a run never lasts this long, so an older lock was left by a crash
const LOG_MAX_BYTES = 200 * 1024;
const LOOK_AHEAD_MS = 5 * MIN; // a window due before the next scheduled run is waited for
const MAX_RUN_MS = 8 * MIN;
const START_CUTOFF_MS = 2 * MIN; // no new message is started this close to the end of the budget
const FRESH_PLAN_MS = 10 * MIN; // a plan this young is trusted: no live check
const CONFIRM_DELAY_MS = 20 * 1000; // Claude shows the window a message began after a short delay
const GAP_MS = 1000;
const WAKE_GAP_MS = lib.RUNNER_WAKE_GAP_MS; // a scheduled run missed (the beat is written at the start and the end of each): the PC slept or was off
const RUN_LIMIT_MS = 9 * MIN; // the scheduled task stops a run after 10 minutes (bgtask.js)

const accountKey = (a) => lib.normalizeDir(a.configDir);
const short = (e) => String((e && e.message) || e || 'failed').split('\n')[0].slice(0, 200);

/** Runs a state write that may fail (the file is busy): one failure must not stop the other accounts. */
function quiet(d, what, fn) {
  try {
    return fn();
  } catch (e) {
    d.say(`${what}: ${short(e)}`);
    return undefined;
  }
}

/** The account list and switches the editors wrote to the shared file; no list yet means the default login. */
function readConfig(state) {
  const settings = state.get('settings') || {};
  const listed = (Array.isArray(settings.accounts) ? settings.accounts : []).filter((a) => a && a.label);
  const accounts = (listed.length ? listed : [{ label: 'Claude', configDir: '' }]).map((a) => ({ label: a.label, configDir: a.configDir || '' }));
  const agent = state.get('agent') || {};
  return {
    accounts,
    autoStartAll: !(settings.values && settings.values.autoStartAll === false),
    enabled: agent.enabled !== false,
    claudePath: typeof agent.claudePath === 'string' ? agent.claudePath : '',
  };
}

const version = (name) => (String(name).match(/claude-code-(\d+(?:\.\d+)*)/) || [])[1] || '0';
const compareVersions = (a, b) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};

/** The newest Claude Code extension's own program in the editors' extension folders, or ''. */
function bundledClaude(home, platform) {
  const exe = platform === 'win32' ? 'claude.exe' : 'claude';
  let best = null;
  for (const editor of ['.vscode', '.vscode-insiders', '.kiro', '.cursor']) {
    const root = path.join(home, editor, 'extensions');
    let names = [];
    try {
      names = fs.readdirSync(root).filter((n) => n.startsWith('anthropic.claude-code-'));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(root, n, 'resources', 'native-binary', exe);
      try {
        const cand = { file, v: version(n), mtime: fs.statSync(file).mtimeMs };
        if (!best || compareVersions(cand.v, best.v) > 0 || (compareVersions(cand.v, best.v) === 0 && cand.mtime > best.mtime)) best = cand;
      } catch {
        // no program in this one
      }
    }
  }
  return best ? best.file : '';
}

/**
 * A Claude command that really exists: the editor's last known path, then the one baked into the task, then the
 * newest copy inside an editor's Claude Code extension. On Windows only a real .exe counts (a file without an
 * extension, such as the npm launcher, cannot be started).
 */
function resolveClaude(candidates, { home = os.homedir(), platform = process.platform, pathEnv = process.env.PATH || '' } = {}) {
  const win = platform === 'win32';
  const usable = (f) => fs.existsSync(f) && (!win || /\.exe$/i.test(f));
  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c)) {
      if (usable(c)) return c;
      continue;
    }
    for (const dir of pathEnv.split(path.delimiter)) {
      const p = dir && path.join(dir, win && !/\.exe$/i.test(c) ? `${c}.exe` : c);
      if (p && usable(p)) return p;
    }
  }
  return bundledClaude(home, platform) || 'claude';
}

/** Of two plans, the one fetched later (a fresh check against Claude's saved copy). */
const newer = (a, b) => (!a ? b : !b ? a : (b.fetchedAt || 0) > (a.fetchedAt || 0) ? b : a);
const fresh = (plan, now) => Boolean(plan && plan.fetchedAt && now - plan.fetchedAt < FRESH_PLAN_MS && plan.fetchedAt <= now + MIN);
const savedPlan = (d, key) => (d.state.get('agentPlans') || {})[key] || null;

/** Live usage, when the login can stand a check: kept for the next runs, so they do not ask again. */
async function checkLive(d, r) {
  const dir = r.account.configDir;
  if (d.noFetch || lib.autoCheckBlock(d.login(dir), d.now(), lib.BACKGROUND_MARGIN_MS) !== '') return null; // an expiring login must not be renewed by a background check
  let plan;
  try {
    plan = await d.fetchPlan(dir, d.claudePath);
  } catch (e) {
    d.say(`${r.account.label}: live usage not read (${short(e)}), using the saved copy`);
    return null;
  }
  if (!plan) return null;
  const kept = { ...plan, fetchedAt: d.now() };
  if (!d.dryRun) quiet(d, `${r.account.label}: usage not kept`, () => d.state.set('agentPlans', (cur) => ({ ...(cur || {}), [r.key]: kept })));
  r.plan = newer(r.plan, kept);
  return kept;
}

/** Why a message would not go out for this plan right now, or null. */
function why(d, key, plan) {
  const tried = (d.state.get('autoStartTried') || {})[key];
  return autostart.skipReason(plan, true, d.now(), tried) || (autostart.weeklyFull(plan, d.now()) ? 'the weekly limit is used up' : null);
}

/**
 * One pass over every account: queue each one's next window, send the due ones, and ask once more after a send so
 * the next window is queued at Claude's real end. d holds everything that touches the outside world, so tests can
 * run it without Claude: now, state { get, set }, login, readPlan, fetchPlan, exclusive, exec, claim, locksDir,
 * env, claudePath, deadline, dryRun, noFetch, say, trace, sleep.
 * Returns { off, sent, skipped, removed, added, next }.
 */
async function runOnce(d) {
  const out = { off: false, sent: [], skipped: [], removed: [], added: [], next: null };
  const cfg = readConfig(d.state);
  if (!cfg.enabled || !cfg.autoStartAll) {
    d.say(`off: ${cfg.autoStartAll ? 'turned off in the extension' : 'auto-start of every account is off'}`);
    out.off = true;
    return out;
  }
  const deadline = d.deadline || Infinity;
  const byKey = new Map();
  for (const a of cfg.accounts) if (!byKey.has(accountKey(a))) byKey.set(accountKey(a), a);
  const ready = [];
  const blocked = [];
  for (const [key, a] of byKey) {
    const login = d.login(a.configDir);
    const block = lib.autoCheckBlock(login, d.now());
    if (block === 'empty' || block === 'busy') {
      d.trace(`${a.label}: skipped, login is ${block}`);
      blocked.push({ account: a, reason: `login is ${block}` });
      continue;
    }
    const plan = newer(await d.readPlan(a.configDir), savedPlan(d, key));
    if (!login && !plan) {
      d.trace(`${a.label}: skipped, no login found`);
      blocked.push({ account: a, reason: 'no login found' });
      continue;
    }
    ready.push({ key, account: a, plan });
  }
  const readyKeys = new Set(ready.map((r) => r.key));
  let list = autostart.normalize(d.state.get('autoStarts') || []);

  // The next window of each account, queued so it starts the moment the last one ends.
  const queue = () => {
    const declined = d.state.get('autoStartsDeclined') || [];
    const tried = d.state.get('autoStartTried') || {};
    const feed = ready.map((r) => ({ key: r.key, plan: r.plan, tried: tried[r.key] }));
    const rolled = autostart.roll(list, feed, declined, d.now());
    list = rolled.list;
    if (rolled.added.length && !d.dryRun) {
      const saved = quiet(d, 'the queue was not saved', () => d.state.set('autoStarts', (cur) => autostart.roll(autostart.normalize(cur), feed, declined, d.now()).list));
      if (saved) list = autostart.normalize(saved);
    }
    for (const x of rolled.added) {
      out.added.push(x);
      d.say(`${d.dryRun ? 'would queue' : 'queued'} the next window of ${byKey.get(x.key).label} for ${new Date(x.start).toISOString()}`);
    }
  };
  const forget = (item) => {
    list = autostart.remove(list, item);
    if (!d.dryRun) quiet(d, 'an entry was not removed', () => d.state.set('autoStarts', (cur) => autostart.remove(autostart.normalize(cur), item)));
  };
  // "Start now" from old usage may be wrong: a session begun since then is running, an editor that knows it drops the
  // entry, and the next run would queue it again, every 5 minutes. So the usage is asked first, only for these.
  const declined = d.state.get('autoStartsDeclined') || [];
  const tried = d.state.get('autoStartTried') || {};
  for (const r of ready) {
    if (fresh(r.plan, d.now()) || d.now() > deadline - START_CUTOFF_MS || Number.isFinite(autostart.windowEnd(r.plan, tried[r.key], d.now()))) continue;
    if (autostart.roll(list, [{ key: r.key, plan: r.plan, tried: tried[r.key] }], declined, d.now()).added.length) await checkLive(d, r);
  }
  queue();

  // Missed by more than a window: sending now would not start the window it was meant for.
  for (const item of autostart.missed(list, d.now())) {
    if (!byKey.has(item.key)) continue;
    forget(item);
    out.removed.push(item);
    d.say(`${d.dryRun ? 'would drop' : 'dropped'} a missed auto-start of ${byKey.get(item.key).label} from ${new Date(item.start).toISOString()}`);
  }
  const { send, drop } = autostart.pickDue(list, d.now());
  for (const item of drop) if (byKey.has(item.key)) forget(item);
  const sentFor = [];
  for (const item of send) {
    const r = ready.find((x) => x.key === item.key);
    if (!r) continue; // not signed in here: left for an editor, or dropped as missed later
    if (d.now() > deadline - START_CUTOFF_MS) {
      d.say(`${r.account.label}: no time left in this run, the auto-start waits for the next one`);
      continue;
    }
    let result;
    try {
      result = await sendOne(d, r, item, forget, deadline);
    } catch (e) {
      d.say(`${r.account.label}: auto-start failed: ${short(e)}`);
      result = { reason: `failed: ${short(e)}` };
    }
    if (result.sentAt) {
      out.sent.push(item);
      sentFor.push(r);
    } else out.skipped.push({ item, reason: result.reason });
  }
  // The new window shows up on Claude's side after a short delay: ask once, so the next one is queued at its real end.
  if (sentFor.length && !d.dryRun && !d.noFetch && d.now() + CONFIRM_DELAY_MS < deadline - START_CUTOFF_MS) {
    await d.sleep(CONFIRM_DELAY_MS);
    for (const r of sentFor) await checkLive(d, r);
  }
  queue(); // a live check that found a running window moves the next entry to its end
  if (d.dryRun) summarize(d, ready, blocked, list);
  const mine = (l) => l.filter((x) => readyKeys.has(x.key));
  out.next = autostart.next(mine(d.dryRun ? list : autostart.normalize(d.state.get('autoStarts') || [])), d.now());
  return out;
}

/** The dry run's last word for each account: when its next window is queued and whether it would send now. */
function summarize(d, ready, blocked, list) {
  const at = (ms) => new Date(ms).toISOString();
  for (const b of blocked) d.say(`summary ${b.account.label}: not handled, ${b.reason}`);
  for (const r of ready) {
    const mine = list.filter((x) => x.key === r.key).sort((a, b) => a.start - b.start)[0];
    const reason = why(d, r.key, r.plan);
    const end = autostart.windowEnd(r.plan, (d.state.get('autoStartTried') || {})[r.key], d.now());
    const running = Number.isFinite(end) ? `; a window runs until ${at(end)}` : '';
    d.say(`summary ${r.account.label}: next queued ${mine ? at(mine.start) : 'nothing'}${running}; ${reason ? `would not send now: ${reason}` : 'would send now: no window is running'}`);
  }
}

/** One due auto-start: claim it, check the usage, send the tiny message. Returns { sentAt } or { reason }. */
async function sendOne(d, r, item, forget, deadline) {
  const { account, key } = r;
  const label = account.label;
  const skip = (reason) => {
    d.say(`${d.dryRun ? 'would skip' : 'skipped'} the auto-start of ${label}: ${reason}`);
    return { reason };
  };
  forget(item); // one-shot: gone whether it runs or not
  if (!d.dryRun && !d.claim(d.locksDir, item, d.now())) return skip('another runner took it');
  // Only a plan older than a few minutes is worth a live check; one found by an earlier run is kept for this.
  if (!fresh(r.plan, d.now())) await checkLive(d, r);
  const first = why(d, key, r.plan);
  if (first) return skip(first);
  if (d.dryRun) {
    d.say(`would send the tiny message for ${label} (due ${new Date(item.start).toISOString()})`);
    return { reason: 'dry run' };
  }
  const env = { ...d.env };
  delete env[lib.ENV_KEY];
  if (account.configDir) env[lib.ENV_KEY] = account.configDir;
  const note = (rec) => d.state.set('autoStartTried', (cur) => ({ ...(cur || {}), [key]: { at: d.now(), ...rec } }));
  // A login whose access token ran out is renewed by this message: not right after a wake or with no network (a
  // renewal whose answer is lost uses up the renewal key, and the next renewal is refused: the login is emptied).
  const needsRenewal = () => lib.autoCheckBlock(d.login(account.configDir), d.now(), lib.BACKGROUND_MARGIN_MS) === 'expired';
  const waitFor = async () => {
    const wait = d.renewalBlock ? await d.renewalBlock() : '';
    if (!wait) return '';
    quiet(d, `${label}: wait not noted`, () => note({ ok: false, transient: true })); // tried again in 10 minutes
    return `its login needs renewing and ${wait === 'waking' ? 'the PC woke a moment ago' : "Claude's sign-in server did not answer"}`;
  };
  const gated = needsRenewal();
  if (gated) {
    const wait = await waitFor();
    if (wait) return skip(wait);
  }
  const job = async ({ child, hold = () => {} }) => {
    const busy = why(d, key, newer(newer(r.plan, await d.readPlan(account.configDir)), savedPlan(d, key))); // again: waiting for the account's lock may have taken a while
    if (busy) return { reason: busy };
    // The token may have come close to running out while this waited for the account's lock.
    const patient = needsRenewal();
    if (patient && d.patientBusy && d.patientBusy(account.configDir)) {
      quiet(d, `${label}: wait not noted`, () => note({ ok: false, transient: true })); // tried again in 10 minutes
      return { reason: 'a renewal of its login started earlier is still running' };
    }
    if (patient && !gated) {
      const wait = await waitFor();
      if (wait) return { reason: wait };
    }
    try {
      note({ ok: null, pending: true }); // before sending: an editor must not send a second one while this one runs
    } catch (e) {
      return { reason: `not sent, the shared file is busy (${short(e)})` };
    }
    const res = await d.exec(d.claudePath, autostart.messageArgs(), env, child, { patient, hold, dir: account.configDir }); // patient: never killed while it may be renewing
    const answered = autostart.answerError(res.stdout);
    if (answered) {
      quiet(d, `${label}: failure not noted`, () => note({ ok: false })); // Claude said no (a used-up limit): not tried again for a while
      return { reason: `failed: ${short(answered)}` };
    }
    if (res.error) {
      quiet(d, `${label}: failure not noted`, () => note({ ok: false, transient: true })); // never reached Claude: tried again soon
      return { reason: `failed: ${short(res.error)}` };
    }
    quiet(d, `${label}: send not noted`, () => note({ ok: true }));
    quiet(d, `${label}: send not logged`, () => d.state.set('autoStartSends', (cur) => autostart.addSend(cur, key, d.now()))); // only a send that went through, for the "others" split
    return { sentAt: d.now() };
  };
  let res;
  try {
    res = await d.exclusive(account.configDir, 'auto-start', job, { maxWaitMs: Math.max(1000, Math.min(autostart.GRACE_MS, deadline - d.now())) });
  } catch (e) {
    quiet(d, `${label}: failure not noted`, () => note({ ok: false, transient: true }));
    res = { reason: `failed: ${short(e)}` };
  }
  if (!res.sentAt) return skip(res.reason);
  quiet(d, `${label}: later windows not moved`, () => d.state.set('autoStarts', (cur) => autostart.reflow(cur, key, res.sentAt))); // the next windows follow this one
  d.say(`sent the tiny message for ${label}: a new 5-hour window has begun`);
  return { sentAt: res.sentAt };
}

/** One run as the scheduler sees it: a pass, and when a window is due before the next run, a wait and one more pass. */
async function runAgent(d) {
  const started = d.now();
  d.deadline = started + MAX_RUN_MS;
  let out = await runOnce(d);
  if (out.off || !out.next) return out;
  const at = out.next.start + autostart.FIRE_DELAY_MS + GAP_MS;
  const wait = at - d.now();
  if (wait <= 0 || wait > LOOK_AHEAD_MS || d.now() + wait > d.deadline - START_CUTOFF_MS) return out;
  if (d.dryRun) {
    d.say(`would wait ${Math.round(wait / 1000)} s for the window due at ${new Date(out.next.start).toISOString()}`);
    return out;
  }
  d.say(`waiting ${Math.round(wait / 1000)} s for the window due at ${new Date(out.next.start).toISOString()}`);
  await d.sleep(wait);
  out = await runOnce(d);
  return out;
}

/** Only one run at a time: the file is created exclusively, and one older than a run can last is taken over. Returns a release function, or null. */
function acquireLock(dir, now = Date.now()) {
  const file = path.join(dir, 'agent.lock');
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 2; i += 1) {
    try {
      fs.writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => fs.rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (now - fs.statSync(file).mtimeMs <= LOCK_STALE_MS) return null;
        fs.unlinkSync(file);
      } catch {
        // released or taken over by another run meanwhile
      }
    }
  }
  return null;
}

/** Adds a line to the log; a file over the limit keeps only its newer half. */
function appendLog(file, line) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${line}\n`);
  if (fs.statSync(file).size <= LOG_MAX_BYTES) return;
  const text = fs.readFileSync(file, 'utf8');
  const tail = text.slice(Math.floor(text.length / 2));
  fs.writeFileSync(file, tail.slice(tail.indexOf('\n') + 1));
}

function parseArgs(argv) {
  const args = { data: '', claude: '', dryRun: false, noFetch: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--data') args.data = argv[(i += 1)] || '';
    else if (argv[i] === '--claude') args.claude = argv[(i += 1)] || '';
    else if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--no-fetch') args.noFetch = true;
  }
  return args;
}

/** The real thing behind runOnce: the shared file, Claude's own files, and the Claude command. */
function realDeps(args) {
  const shared = require('./shared');
  const live = require('./live');
  const once = require('./once');
  const logFile = path.join(args.data, 'agent.log');
  const stamp = (msg) => `${new Date().toISOString()} ${msg}`;
  const state = shared.values(path.join(args.data, 'state.json'));
  // Runs every 5 minutes: a longer gap since the last run means the PC slept or was off (see lib.beat).
  const beatFile = path.join(args.data, 'agent-beat');
  let lastRun = 0;
  try {
    lastRun = Number(fs.readFileSync(beatFile, 'utf8')) || 0;
  } catch {
    // first run
  }
  let woke = lib.beat({ beatAt: lastRun }, Date.now(), WAKE_GAP_MS);
  const writeBeat = () => {
    if (args.dryRun) return;
    try {
      fs.writeFileSync(beatFile, String(Date.now()));
    } catch {
      // the data folder is not writable: wake detection is a convenience
    }
  };
  writeBeat();
  const running = new Set(); // patient Claude runs still going: the run waits for them before it ends (see main)
  const startedAt = Date.now();
  const d = {
    now: Date.now,
    state,
    login: (dir) => lib.loginState(dir),
    readPlan: (dir) => lib.readPlanUsage(dir),
    fetchPlan: (dir, claudePath) =>
      once.exclusive(
        dir,
        'agent-usage',
        (tools) => {
          // Waiting for the account's lock may have taken a while: the login may be about to expire by now.
          if (lib.autoCheckBlock(lib.loginState(dir), Date.now(), lib.BACKGROUND_MARGIN_MS) !== '') throw new Error('the login is about to expire');
          return live.fetchUsageOnce(dir, claudePath, tools);
        },
        { maxWaitMs: 60 * 1000 }
      ).then((answer) => live.planFromLive(answer)),
    exclusive: once.exclusive,
    renewalBlock: async () => lib.renewalBlock({ now: Date.now(), wokeAt: woke.wokeAt, online: await lib.probeOnline() }),
    patientBusy: (dir) => lib.patientRunning(lib.patientFile(args.data, dir)),
    exec: (claudePath, cmdArgs, env, child, { patient = false, hold = () => {}, dir = '' } = {}) =>
      new Promise((resolve) => {
        // A patient wait stops in time for the scheduled task's limit; Claude itself runs on (it was started detached).
        const waitMs = Math.max(30 * 1000, Math.min(lib.PATIENT_MS, startedAt + RUN_LIMIT_MS - Date.now()));
        const proc = lib.runClaude(claudePath, cmdArgs, { env, timeoutMs: 90000, patient, waitMs, pidFile: patient ? lib.patientFile(args.data, dir) : '' }, (error, stdout) => resolve({ error, stdout: String(stdout || '') }));
        child(proc);
        if (!patient) return;
        hold(proc.exited, 2 * lib.PATIENT_MS); // the account's lock stays until Claude has really ended
        running.add(proc.exited);
        proc.exited.then(() => running.delete(proc.exited));
      }),
    /** At the end of a run: waits (up to budgetMs) for patient runs still going, then beats again. */
    finish: async (budgetMs) => {
      if (running.size) {
        let timer;
        await Promise.race([Promise.all([...running]), new Promise((r) => (timer = setTimeout(r, budgetMs)))]);
        clearTimeout(timer);
      }
      writeBeat();
    },
    claim: autostart.claim,
    locksDir: path.join(args.data, 'locks'),
    // A wait that ends a minute or more late means the PC slept meanwhile: the network may still be reconnecting.
    sleep: (ms) =>
      new Promise((r) => {
        const from = Date.now();
        setTimeout(() => {
          if (Date.now() - from - ms > MIN) woke = { ...woke, wokeAt: Date.now() };
          r();
        }, ms);
      }),
    env: process.env,
    dryRun: args.dryRun,
    noFetch: args.noFetch,
    claudePath: 'claude',
    say: (msg) => {
      console.log(stamp(msg));
      if (!args.dryRun) {
        try {
          appendLog(logFile, stamp(msg));
        } catch {
          // the log is a convenience
        }
      }
    },
    trace: (msg) => {
      if (args.dryRun) console.log(stamp(msg));
    },
  };
  d.claudePath = resolveClaude([readConfig(state).claudePath, args.claude]);
  return d;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (!args.data) {
    console.error('usage: node agent.js --data <dataDir> [--dry-run] [--no-fetch] [--claude <path>]');
    return 2;
  }
  args.data = path.resolve(args.data);
  const started = Date.now();
  const release = args.dryRun ? () => {} : acquireLock(path.join(args.data, 'locks'));
  if (!release) return 0; // another run is working
  let d = null;
  try {
    d = realDeps(args);
    await runAgent(d);
    return 0;
  } catch (e) {
    const line = `${new Date().toISOString()} failed: ${short(e)}`;
    console.error(line);
    try {
      if (!args.dryRun) appendLog(path.join(args.data, 'agent.log'), line);
    } catch {
      // the data folder is not writable: nothing more to do
    }
    return 1;
  } finally {
    // A Claude left running (it may be renewing a login) is waited for: it was started detached, so it is not
    // stopped when this run ends, but the locks stay right while it lives.
    if (d) await d.finish(Math.max(0, started + RUN_LIMIT_MS - Date.now())).catch(() => {});
    release();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}

module.exports = { runOnce, runAgent, readConfig, resolveClaude, bundledClaude, acquireLock, appendLog, parseArgs, realDeps, main, LOG_MAX_BYTES, LOCK_STALE_MS, MAX_RUN_MS, FRESH_PLAN_MS };
