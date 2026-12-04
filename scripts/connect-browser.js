#!/usr/bin/env node
// Starts Claude on one account with the Chrome of another account.
//
//   node scripts/connect-browser.js --as Abhishek --browser Kaya          a chat in this terminal
//   node scripts/connect-browser.js --as Abhishek --browser Kaya --test   only checks the connection
//   node scripts/connect-browser.js                                       lists the accounts
//
// --as pays for the tokens. --browser is the account the Chrome extension is signed in to: only the bridge to
// Chrome uses its login. Nothing is saved in any account: the connection is in a temporary file, removed at
// the end. The bridge is an internal Claude Code flag (--claude-in-chrome-mcp), so an update can change it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

/** The accounts of Claude Accounts, from the settings of VS Code (or Kiro): { name: folder }. */
function accounts() {
  const base = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  for (const app of ['Code', 'Kiro']) {
    try {
      const text = fs.readFileSync(path.join(base, app, 'User', 'settings.json'), 'utf8');
      const list = text.match(/"claudeAccounts\.accounts"\s*:\s*(\[[^\]]*\])/);
      if (!list) continue;
      const out = JSON.parse(list[1].replace(/,\s*([\]}])/g, '$1'));
      return Object.fromEntries(out.filter((a) => a.label && a.configDir).map((a) => [a.label, a.configDir]));
    } catch {
      // not this editor
    }
  }
  return {};
}

const arg = (name) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const all = accounts();
const find = (name) => Object.keys(all).find((k) => k.toLowerCase() === String(name || '').toLowerCase());
const as = find(arg('as'));
const owner = find(arg('browser'));
if (!as || !owner) {
  console.log(`Use: node scripts/connect-browser.js --as <account> --browser <account> [--test]\nAccounts: ${Object.keys(all).join(', ') || 'none found'}`);
  process.exit(1);
}

const server = `chrome-${owner.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-browser-'));
const config = path.join(dir, 'mcp.json');
fs.writeFileSync(config, JSON.stringify({ mcpServers: { [server]: { type: 'stdio', command: 'claude', args: ['--claude-in-chrome-mcp'], env: { CLAUDE_CONFIG_DIR: all[owner] } } } }));

const env = { ...process.env, CLAUDE_CONFIG_DIR: all[as] };
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']) delete env[k];
// --no-chrome: only the asked browser, not also the one of the account the chat runs on.
const base = ['--no-chrome', '--mcp-config', config];
let status = 1;
try {
  if (process.argv.includes('--test')) {
    const tool = `mcp__${server}__list_connected_browsers`;
    const args = ['-p', `Call ${tool} once. Reply with ONLY its raw result, or ERROR and the exact error text.`, ...base, '--strict-mcp-config', '--allowedTools', tool, '--model', 'haiku', '--max-turns', '3', '--output-format', 'json', '--no-session-persistence', '--setting-sources', '', '--disable-slash-commands', '--system-prompt', 'You run one tool and report its result verbatim.'];
    const r = spawnSync('claude', args, { env, cwd: os.tmpdir(), encoding: 'utf8', input: '', timeout: 120000, windowsHide: true });
    try {
      const j = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
      const text = String(j.result).replace(/\s+/g, ' ').trim();
      status = !j.is_error && /"deviceId"/.test(text) ? 0 : 1;
      console.log(`${status === 0 ? 'CONNECTED' : 'NOT CONNECTED'}: ${as} -> browser of ${owner} | $${(j.total_cost_usd || 0).toFixed(4)}\n${text.slice(0, 500)}`);
    } catch {
      console.log(`NOT CONNECTED: no result. ${String(r.error || r.stderr || r.stdout).slice(0, 400)}`);
    }
  } else {
    console.log(`Claude on ${as}, with the Chrome of ${owner} (tools: ${server}).`);
    const r = spawnSync('claude', base, { env, stdio: 'inherit' });
    if (r.error) console.error(`Could not start Claude: ${r.error.message}`);
    status = r.status === null ? 1 : r.status;
  }
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
process.exit(status);
