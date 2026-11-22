// Starts Edge on its own temporary profile and connects to it (works while your own Edge is open).
const { chromium } = require('playwright-core');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find((p) => fs.existsSync(p));

async function launch(port = 9333) {
  if (!EDGE) throw new Error('Microsoft Edge was not found.');
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'edge-capture-'));
  const proc = spawn(EDGE, [`--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--hide-scrollbars', '--force-color-profile=srgb', 'about:blank'], { stdio: 'ignore' });
  // Edge starts helper processes that outlive proc.kill(), so stop every process using this
  // profile and delete the profile folder. Also runs on exit, in case a script throws before close().
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    const tag = path.basename(profile);
    spawnSync('powershell.exe', ['-NoProfile', '-Command',
      `Get-CimInstance Win32_Process -Filter "Name='msedge.exe'" | Where-Object { $_.CommandLine -like '*${tag}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`],
    { stdio: 'ignore' });
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch {
      // A locked leftover is harmless; the next Temp cleanup removes it.
    }
  };
  process.on('exit', cleanup);
  let browser = null;
  for (let i = 0; i < 40 && !browser; i += 1) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!browser) {
    cleanup();
    throw new Error('Could not connect to Edge.');
  }
  return {
    browser,
    async close() {
      await browser.close().catch(() => {});
      cleanup();
    },
  };
}

module.exports = { launch };
