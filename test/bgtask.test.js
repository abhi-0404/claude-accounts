// The scheduled task of the background auto-start (bgtask.js). Only the task definition and the staging are
// tested; schtasks itself is replaced by a recorder, so nothing is registered on this PC.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bgtask = require('../bgtask');

const root = path.join(__dirname, '..');
const sample = { user: 'PC\\me', node: 'C:\\Program Files\\nodejs\\node.exe', script: 'D:\\data\\agent\\agent.js', dataDir: 'D:\\data', claudePath: 'C:\\Users\\me\\.local\\bin\\claude.exe', wake: false };
const unescape = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const tmp = (t, name) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), name));
  t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return d;
};

test('the task starts at logon and every 5 minutes, hidden, on battery too, one run at a time', () => {
  const xml = bgtask.buildXml(sample);
  assert.match(xml, /<LogonTrigger>[\s\S]*<UserId>PC\\me<\/UserId>[\s\S]*<\/LogonTrigger>/);
  assert.match(xml, /<TimeTrigger>[\s\S]*<Interval>PT5M<\/Interval>[\s\S]*<\/TimeTrigger>/);
  assert.doesNotMatch(xml, /<Duration>/, 'it repeats for ever');
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.doesNotMatch(xml, /<Password>/);
  assert.match(xml, /<StartWhenAvailable>true<\/StartWhenAvailable>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false</);
  assert.match(xml, /<StopIfGoingOnBatteries>false</);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew</);
  assert.match(xml, /<ExecutionTimeLimit>PT10M</);
  assert.match(xml, /<Hidden>true</);
  assert.match(xml, /<WakeToRun>false</);
  assert.match(bgtask.buildXml({ ...sample, wake: true }), /<WakeToRun>true</);
});

test('the action runs Node through a headless conhost, with every path quoted', () => {
  const xml = bgtask.buildXml(sample);
  assert.match(xml, /<Command>conhost\.exe<\/Command>/);
  const args = unescape(xml.match(/<Arguments>([\s\S]*?)<\/Arguments>/)[1]);
  assert.equal(args, '--headless "C:\\Program Files\\nodejs\\node.exe" "D:\\data\\agent\\agent.js" --data "D:\\data" --claude "C:\\Users\\me\\.local\\bin\\claude.exe"');
});

test('a trailing backslash cannot swallow the closing quote, and no Claude path leaves out the flag', () => {
  const xml = bgtask.buildXml({ ...sample, dataDir: 'D:\\data\\', claudePath: '' });
  const args = unescape(xml.match(/<Arguments>([\s\S]*?)<\/Arguments>/)[1]);
  assert.ok(args.endsWith('--data "D:\\data"'), args);
  assert.doesNotMatch(args, /--claude/);
});

test('characters that mean something in XML are escaped in paths and the user name', () => {
  const nasty = { ...sample, user: 'A&B\\<me>', node: 'C:\\R&D\\node.exe', script: "D:\\it's\\<a>\\agent.js", claudePath: 'C:\\x "y"\\claude.exe' };
  const xml = bgtask.buildXml(nasty);
  assert.match(xml, /<UserId>A&amp;B\\&lt;me&gt;<\/UserId>/);
  const raw = xml.match(/<Arguments>([\s\S]*?)<\/Arguments>/)[1];
  assert.doesNotMatch(raw, /[<>"]|&(?!(amp|lt|gt|quot|apos);)/, 'only entities remain');
  assert.equal(unescape(raw), '--headless "C:\\R&D\\node.exe" "D:\\it\'s\\<a>\\agent.js" --data "D:\\data" --claude "C:\\x "y"\\claude.exe"');
});

test('the XML is well formed: every tag closes', () => {
  const xml = bgtask.buildXml(sample).replace(/<\?xml[^>]*\?>/, '').replace(/<!--[\s\S]*?-->/g, '');
  const stack = [];
  for (const m of xml.matchAll(/<(\/?)([A-Za-z]+)([^>]*?)(\/?)>/g)) {
    if (m[4]) continue;
    if (m[1]) assert.equal(stack.pop(), m[2], `unexpected </${m[2]}>`);
    else stack.push(m[2]);
  }
  assert.deepEqual(stack, []);
  assert.match(bgtask.buildXml(sample), /^<\?xml version="1.0" encoding="UTF-16"\?>/);
});

test('schtasks gets UTF-16 with a byte order mark', () => {
  const xml = bgtask.buildXml({ ...sample, node: 'C:\\Ünï\\node.exe' });
  const bytes = bgtask.encodeXml(xml);
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xfe);
  assert.equal(bytes.subarray(2).toString('utf16le'), xml);
});

/** Every file agent.js needs, by following its requires of our own files. */
function requireGraph(start) {
  const seen = new Set();
  const visit = (f) => {
    if (seen.has(f)) return;
    seen.add(f);
    for (const m of fs.readFileSync(path.join(root, f), 'utf8').matchAll(/require\('\.\/([\w-]+)'\)/g)) visit(`${m[1]}.js`);
  };
  visit(start);
  return [...seen].sort();
}

test('the copied runtime files are exactly what agent.js needs', () => {
  assert.deepEqual([...bgtask.RUNTIME_FILES].sort(), requireGraph('agent.js'));
  for (const f of bgtask.RUNTIME_FILES) assert.ok(fs.existsSync(path.join(root, f)), `${f} is missing`);
  assert.ok(!fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8').split(/\r?\n/).some((l) => bgtask.RUNTIME_FILES.includes(l.trim())), 'the package must ship them');
});

test('the runtime files never load the VS Code API', () => {
  for (const f of bgtask.RUNTIME_FILES) assert.doesNotMatch(fs.readFileSync(path.join(root, f), 'utf8'), /require\('vscode'\)/, f);
});

test('without permission for the logon trigger the task is also built without it', () => {
  const xml = bgtask.buildXml({ ...sample, logon: false });
  assert.doesNotMatch(xml, /LogonTrigger/);
  assert.match(xml, /<TimeTrigger>[\s\S]*PT5M/);
  assert.match(bgtask.buildXml({ ...sample, logon: true }), /<LogonTrigger>/);
  assert.match(bgtask.buildXml(sample), /<LogonTrigger>/, 'on by default');
});

test('install copies the runtime once per version and registers the task through schtasks', async (t) => {
  const dataDir = tmp(t, 'ca-bgtask-');
  const calls = [];
  const run = async (cmd, args) => calls.push([cmd, ...args]);
  const opts = { dataDir, claudePath: 'C:\\c\\claude.exe', version: '9.9.9', nodePath: process.execPath, user: 'PC\\me', run, platform: 'win32' };
  assert.deepEqual(await bgtask.install(opts), { ok: true, reason: '' });
  for (const f of bgtask.RUNTIME_FILES) assert.ok(fs.existsSync(path.join(dataDir, 'agent', f)), f);
  assert.equal(fs.readFileSync(path.join(dataDir, 'agent', 'version.txt'), 'utf8'), '9.9.9');
  const [cmd, ...rest] = calls[0];
  assert.equal(cmd, 'schtasks');
  assert.deepEqual(rest, ['/Create', '/TN', 'Claude Accounts Auto-start', '/XML', path.join(dataDir, 'agent', 'task.xml'), '/F']);
  const file = fs.readFileSync(path.join(dataDir, 'agent', 'task.xml'));
  assert.equal(file[0], 0xff);
  const xml = file.subarray(2).toString('utf16le');
  assert.ok(xml.includes(path.join(dataDir, 'agent', 'agent.js')), 'the task points at the copy, not the extension folder');
  assert.ok(xml.includes(process.execPath));
  assert.match(xml, /LogonTrigger/);
  // Same version: not copied again. A new version: copied again.
  const staged = path.join(dataDir, 'agent', 'agent.js');
  fs.writeFileSync(staged, '// edited');
  await bgtask.install(opts);
  assert.equal(fs.readFileSync(staged, 'utf8'), '// edited');
  await bgtask.install({ ...opts, version: '10.0.0' });
  assert.notEqual(fs.readFileSync(staged, 'utf8'), '// edited');
});

test('access denied for the logon trigger: the task is registered again without it', async (t) => {
  const dataDir = tmp(t, 'ca-bgtask-');
  const seen = [];
  const run = async (cmd, args) => {
    const xml = fs.readFileSync(args[4]).subarray(2).toString('utf16le');
    seen.push(/LogonTrigger/.test(xml));
    if (seen.length === 1) throw Object.assign(new Error('Command failed: schtasks'), { stderr: 'ERROR: Access is denied.' });
  };
  const r = await bgtask.install({ dataDir, version: '1', nodePath: process.execPath, run, platform: 'win32' });
  assert.deepEqual(r, { ok: true, reason: '' });
  assert.deepEqual(seen, [true, false]);
});

test('without Node nothing is registered', async (t) => {
  const dataDir = tmp(t, 'ca-bgtask-');
  const empty = tmp(t, 'ca-nonode-');
  const calls = [];
  const run = async (cmd) => {
    calls.push(cmd);
    if (cmd === 'where') throw new Error('not found');
  };
  const r = await bgtask.install({ dataDir, version: '1', run, platform: 'win32', env: { ProgramFiles: empty, 'ProgramFiles(x86)': empty, LOCALAPPDATA: empty } });
  assert.deepEqual(r, { ok: false, reason: 'node not found' });
  assert.ok(!calls.includes('schtasks'));
});

test('the usual Node folder wins over PATH, and a per-shell or temp copy is never used', async (t) => {
  const pf = tmp(t, 'ca-pf-');
  fs.mkdirSync(path.join(pf, 'nodejs'));
  fs.writeFileSync(path.join(pf, 'nodejs', 'node.exe'), '');
  const env = { ProgramFiles: pf, 'ProgramFiles(x86)': pf, LOCALAPPDATA: '' };
  const where = async () => ({ stdout: `${process.execPath}\r\n` });
  assert.equal(await bgtask.findNode(where, env), path.join(pf, 'nodejs', 'node.exe'));
  assert.equal(bgtask.temporary('C:\\Users\\me\\AppData\\Local\\fnm_multishells\\123_45\\node.exe', {}), true);
  assert.equal(bgtask.temporary('C:\\Users\\me\\AppData\\Local\\nvm\\temp\\node.exe', {}), true);
  assert.equal(bgtask.temporary('C:\\Users\\me\\AppData\\Local\\Temp\\x\\node.exe', {}), true);
  assert.equal(bgtask.temporary(path.join(os.tmpdir(), 'node.exe'), {}), true);
  assert.equal(bgtask.temporary('C:\\Program Files\\nodejs\\node.exe', {}), false);
  // Nothing usual and only a temporary copy on PATH: no Node.
  const nothing = tmp(t, 'ca-nothing-');
  const tempCopy = path.join(nothing, 'fnm_multishells', 'node.exe');
  fs.mkdirSync(path.dirname(tempCopy));
  fs.writeFileSync(tempCopy, '');
  assert.equal(await bgtask.findNode(async () => ({ stdout: tempCopy }), { ProgramFiles: nothing, 'ProgramFiles(x86)': nothing }), null);
});

test('a schtasks failure is reported, not thrown', async (t) => {
  const dataDir = tmp(t, 'ca-bgtask-');
  const run = async () => {
    throw new Error('Something else failed.');
  };
  const r = await bgtask.install({ dataDir, version: '1', nodePath: process.execPath, run, platform: 'win32' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /Something else failed/);
});

test('other systems than Windows are left alone', async () => {
  const run = () => assert.fail('must not run anything');
  assert.deepEqual(await bgtask.install({ dataDir: 'x', run, platform: 'linux' }), { ok: false, reason: 'windows only' });
  assert.deepEqual(await bgtask.uninstall({ run, platform: 'darwin' }), { ok: false, reason: 'windows only' });
  assert.deepEqual(await bgtask.status({ run, platform: 'linux' }), { installed: false });
});

test('uninstall removes the task and the copy, and a missing task is fine', async (t) => {
  const dataDir = tmp(t, 'ca-bgtask-');
  fs.mkdirSync(path.join(dataDir, 'agent'));
  fs.writeFileSync(path.join(dataDir, 'agent', 'agent.js'), '');
  fs.writeFileSync(path.join(dataDir, 'state.json'), '{}');
  const calls = [];
  const run = async (cmd, args) => {
    calls.push([cmd, ...args]);
    throw new Error('ERROR: The system cannot find the file specified.');
  };
  assert.deepEqual(await bgtask.uninstall({ dataDir, run, platform: 'win32' }), { ok: true });
  assert.deepEqual(calls[0], ['schtasks', '/Delete', '/TN', 'Claude Accounts Auto-start', '/F']);
  assert.ok(!fs.existsSync(path.join(dataDir, 'agent')));
  assert.ok(fs.existsSync(path.join(dataDir, 'state.json')), 'the shared data stays');
});

test('status says whether the task exists', async () => {
  assert.deepEqual(await bgtask.status({ run: async () => {}, platform: 'win32' }), { installed: true });
  assert.deepEqual(await bgtask.status({ run: async () => { throw new Error('no'); }, platform: 'win32' }), { installed: false });
});
