const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('../chrome-helper');

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-'));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test('the helper is copied to its fixed place, and an older copy is replaced', (t) => {
  const to = path.join(tmp(t), 'data', h.FOLDER);
  const from = path.join(__dirname, '..', h.FOLDER);
  h.copyHelper(from, to);
  fs.writeFileSync(path.join(to, 'background.js'), 'old');
  h.copyHelper(from, to);
  assert.deepEqual(fs.readdirSync(to).sort(), ['background.js', 'guide.html', 'manifest.json']);
  for (const f of fs.readdirSync(to)) assert.equal(fs.readFileSync(path.join(to, f), 'utf8'), fs.readFileSync(path.join(from, f), 'utf8'));
});

test('the helper asks Chrome for no access to pages', () => {
  const m = require('../chrome-same-window/manifest.json');
  assert.deepEqual(m.permissions, ['tabGroups', 'storage']);
  assert.equal(m.host_permissions, undefined);
});

test('only profiles with the Claude extension are offered, and it is known where the helper was added', (t) => {
  const d = tmp(t);
  const put = (id, claude, settings) => {
    fs.mkdirSync(path.join(d, id, 'Extensions', claude ? 'fcoeoabgfenejglbffodgkkbkcdhcgfn' : 'other'), { recursive: true });
    fs.writeFileSync(path.join(d, id, 'Secure Preferences'), JSON.stringify({ extensions: { settings } }));
  };
  fs.writeFileSync(path.join(d, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Work' }, 'Profile 1': { name: 'Home' }, 'Profile 2': { name: 'Plain' } } } }));
  put('Default', true, { a: { path: 'D:\\data\\chrome-same-window' } });
  put('Profile 1', true, { a: { path: 'x\\1.0_0' }, b: {} });
  put('Profile 2', false, {});
  assert.deepEqual(h.profiles(d), [{ id: 'Default', name: 'Work', added: true }, { id: 'Profile 1', name: 'Home', added: false }]);
  assert.deepEqual(h.profiles(path.join(d, 'none')), []);
});

test('the button: pick a profile, the guide opens in it; an added helper or no profile is said', async () => {
  const said = [];
  const opened = [];
  let choose = (l) => l[0];
  const vscode = {
    EventEmitter: class { fire() {} },
    TreeItem: class {},
    window: {
      registerTreeDataProvider: () => ({}),
      showQuickPick: async (l) => choose(l),
      showInformationMessage: async (m) => void said.push(m),
      showWarningMessage: async (m) => void said.push(m),
    },
  };
  const real = { ...h };
  let list = [{ id: 'Profile 1', name: 'Home', added: false }];
  Object.assign(h, { chromeExe: () => 'chrome.exe', profiles: () => list, openGuide: (...a) => opened.push(a) });
  try {
    const view = require('../browsers').register({ vscode, log: {}, accounts: () => [], home: () => '', script: () => '', helperDir: () => 'D:\\data\\h' });
    await view.sameWindow();
    assert.deepEqual(opened, [['chrome.exe', 'Profile 1', 'D:\\data\\h']]);
    assert.match(said.pop(), /guide opened in Chrome \("Home"\)/);
    choose = () => undefined;
    await view.sameWindow();
    choose = (l) => l[0];
    list = [{ id: 'Default', name: 'Work', added: true }];
    await view.sameWindow();
    assert.match(said.pop(), /already added to "Work"/);
    list = [];
    await view.sameWindow();
    assert.match(said.pop(), /No Chrome profile/);
    assert.equal(opened.length, 1, 'nothing opens otherwise');
    assert.equal(said.length, 0);
  } finally {
    Object.assign(h, real);
  }
});
