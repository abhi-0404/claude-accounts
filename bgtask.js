// The Windows scheduled task that runs the background auto-start (agent.js) every few minutes, whether or not an
// editor is open. Plain Node, no VS Code. The extension folder changes with every version, so the few files the
// agent needs are copied into <dataDir>/agent and the task points there.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const TASK_NAME = 'Claude Accounts Auto-start';
const INTERVAL_MINUTES = 5;
// agent.js and everything it requires (the test checks this list against the real requires).
const RUNTIME_FILES = ['agent.js', 'autostart.js', 'lib.js', 'live.js', 'once.js', 'shared.js', 'broker.js'];

const WINDOWS_ONLY = { ok: false, reason: 'windows only' };

/** Text for an XML element: the five characters that mean something in XML. */
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** A path as one command line argument (a trailing backslash would swallow the closing quote). */
const arg = (p) => `"${String(p).replace(/\\+$/, '')}"`;

/**
 * The task definition. At logon and then every 5 minutes; StartWhenAvailable runs a missed start after sleep;
 * battery does not stop it; a second run is not started while one is going. conhost --headless runs Node with
 * no console window, so nothing flashes on screen every 5 minutes.
 * opts: { user, node, script, dataDir, claudePath, wake, logon } (logon false leaves the logon trigger out, for a PC
 * that refuses it to a user without admin rights; the 5-minute repeat still starts it soon after logon)
 */
function buildXml(opts) {
  const args = ['--headless', arg(opts.node), arg(opts.script), '--data', arg(opts.dataDir)];
  if (opts.claudePath) args.push('--claude', arg(opts.claudePath));
  const user = esc(opts.user);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Starts each Claude account's next 5-hour session window, even when no editor is open (Claude Accounts extension).</Description>
  </RegistrationInfo>
  <Triggers>${opts.logon === false ? '' : `
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${user}</UserId>
    </LogonTrigger>`}
    <TimeTrigger>
      <Repetition>
        <Interval>PT${INTERVAL_MINUTES}M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>2024-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${user}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>true</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>${opts.wake ? 'true' : 'false'}</WakeToRun>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${esc(args.join(' '))}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** schtasks only reads an XML file saved as UTF-16 with a byte order mark. */
const encodeXml = (xml) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);

/** A Node that comes and goes (a version manager's per-shell copy, a temp folder) must not be the one a task depends on. */
const temporary = (f, env) => /fnm_multishells|[\\/]nvm[\\/]temp|[\\/]temp[\\/]/i.test(f) || [env.TEMP, env.TMP, os.tmpdir()].some((d) => d && f.toLowerCase().startsWith(String(d).toLowerCase()));

/**
 * Node's own program: the usual install folders first (C:\Program Files\nodejs), then node.exe on PATH, except
 * temporary copies. Null when there is none.
 */
async function findNode(run = execFileAsync, env = process.env) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const usual = [path.join(pf, 'nodejs', 'node.exe'), path.join(pf86, 'nodejs', 'node.exe'), ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe')] : [])];
  const hit = usual.find((f) => fs.existsSync(f));
  if (hit) return hit;
  try {
    const r = await run('where', ['node.exe'], { windowsHide: true, timeout: 10000 });
    const text = typeof r === 'string' ? r : String((r && r.stdout) || '');
    return text.split(/\r?\n/).map((f) => f.trim()).find((f) => /node\.exe$/i.test(f) && !temporary(f, env) && fs.existsSync(f)) || null;
  } catch {
    return null; // not on PATH
  }
}

/** Copies the runtime files to <dataDir>/agent, only when the version changed (or a file is missing). Returns the agent.js path. */
function stage({ dataDir, version, srcDir = __dirname }) {
  const dir = path.join(dataDir, 'agent');
  fs.mkdirSync(dir, { recursive: true });
  const stamp = path.join(dir, 'version.txt');
  let have = '';
  try {
    have = fs.readFileSync(stamp, 'utf8').trim();
  } catch {
    // first time
  }
  if (have !== String(version) || RUNTIME_FILES.some((f) => !fs.existsSync(path.join(dir, f)))) {
    for (const f of RUNTIME_FILES) fs.copyFileSync(path.join(srcDir, f), path.join(dir, f));
    fs.writeFileSync(stamp, String(version));
  }
  return path.join(dir, 'agent.js');
}

const currentUser = (env = process.env) => (env.USERDOMAIN && env.USERNAME ? `${env.USERDOMAIN}\\${env.USERNAME}` : env.USERNAME || os.userInfo().username);

const denied = (e) => /access is denied|0x80070005/i.test(`${(e && e.message) || ''} ${(e && e.stderr) || ''}`);

/**
 * Registers (or replaces) the task. Returns { ok, reason }. Without permission for the logon trigger it tries again
 * with the repeating trigger alone.
 * opts: { dataDir, claudePath, version, wake, srcDir, nodePath, user, run, platform, env } (the last six are for tests)
 */
async function install(opts) {
  if ((opts.platform || process.platform) !== 'win32') return WINDOWS_ONLY;
  const run = opts.run || execFileAsync;
  const node = opts.nodePath || (await findNode(run, opts.env));
  if (!node) return { ok: false, reason: 'node not found' };
  try {
    const script = stage({ dataDir: opts.dataDir, version: opts.version, srcDir: opts.srcDir });
    const file = path.join(opts.dataDir, 'agent', 'task.xml');
    const create = async (logon) => {
      fs.writeFileSync(file, encodeXml(buildXml({ user: opts.user || currentUser(), node, script, dataDir: opts.dataDir, claudePath: opts.claudePath, wake: opts.wake, logon })));
      await run('schtasks', ['/Create', '/TN', TASK_NAME, '/XML', file, '/F'], { windowsHide: true, timeout: 20000 });
    };
    try {
      await create(true);
    } catch (e) {
      if (!denied(e)) throw e;
      await create(false);
    }
    return { ok: true, reason: '' };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e).split('\n')[0].slice(0, 200) };
  }
}

/** Removes the task (and the copied files when dataDir is given). Not finding it is fine. */
async function uninstall(opts = {}) {
  if ((opts.platform || process.platform) !== 'win32') return WINDOWS_ONLY;
  try {
    await (opts.run || execFileAsync)('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { windowsHide: true, timeout: 20000 });
  } catch {
    // not registered
  }
  if (opts.dataDir) fs.rmSync(path.join(opts.dataDir, 'agent'), { recursive: true, force: true });
  return { ok: true };
}

/** Whether the task is registered now. */
async function status(opts = {}) {
  if ((opts.platform || process.platform) !== 'win32') return { installed: false };
  try {
    await (opts.run || execFileAsync)('schtasks', ['/Query', '/TN', TASK_NAME], { windowsHide: true, timeout: 20000 });
    return { installed: true };
  } catch {
    return { installed: false };
  }
}

module.exports = { install, uninstall, status, buildXml, encodeXml, findNode, temporary, stage, TASK_NAME, RUNTIME_FILES, INTERVAL_MINUTES };
