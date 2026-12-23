// The Chrome helper that keeps Claude's tabs in the window already open (chrome-same-window). Chrome lets no program
// add an extension by itself, nor open its extensions page, so this keeps a copy at a fixed place, opens a short
// guide in the right profile, and tells which profiles have it. Chrome's own files are only read.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const FOLDER = 'chrome-same-window';
const CLAUDE_ID = 'fcoeoabgfenejglbffodgkkbkcdhcgfn'; // Claude in Chrome
const userData = (env = process.env) => path.join(env.LOCALAPPDATA || '', 'Google', 'Chrome', 'User Data');

/** Copies the helper to its fixed place; Chrome loads it from there, so an update of this extension never breaks it. */
function copyHelper(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const f of ['background.js', 'manifest.json', 'guide.html']) {
    const text = fs.readFileSync(path.join(from, f), 'utf8');
    const file = path.join(to, f);
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) continue;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  }
}

const read = (f) => {
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  } catch {
    return null;
  }
};

/** Chrome profiles with Claude's extension: { id, name, added }. added: the helper is loaded there. */
function profiles(dir = userData()) {
  const known = (((read(path.join(dir, 'Local State')) || {}).profile || {}).info_cache) || {};
  return Object.keys(known).filter((id) => fs.existsSync(path.join(dir, id, 'Extensions', CLAUDE_ID))).map((id) => {
    const added = ['Secure Preferences', 'Preferences'].some((f) => {
      const all = (((read(path.join(dir, id, f)) || {}).extensions || {}).settings) || {};
      return Object.values(all).some((x) => x && typeof x.path === 'string' && path.basename(x.path.replace(/\\/g, '/')) === FOLDER);
    });
    return { id, name: known[id].name || id, added };
  });
}

function chromeExe(env = process.env) {
  return [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter(Boolean).map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')).find((f) => fs.existsSync(f)) || '';
}

/** Opens the guide in one profile, as a tab of its open window. */
function openGuide(exe, id, dir) {
  const p = spawn(exe, [`--profile-directory=${id}`, pathToFileURL(path.join(dir, 'guide.html')).href], { detached: true, stdio: 'ignore' });
  p.on('error', () => {});
  p.unref();
}

module.exports = { FOLDER, copyHelper, profiles, chromeExe, openGuide };
