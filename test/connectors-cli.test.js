// Runs Claude's real `claude mcp add-json` against throwaway login folders (never your own accounts), to prove the
// command we build writes the server where Claude reads it, and that a second pass adds nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const c = require('../connectors');
const lib = require('../lib');

let hasClaude = true;
try {
  execFileSync('claude', ['--version'], { stdio: 'ignore', windowsHide: true });
} catch {
  hasClaude = false;
}

const run = (dir, args) => execFileSync('claude', args, { env: { ...process.env, CLAUDE_CONFIG_DIR: dir }, encoding: 'utf8', windowsHide: true, timeout: 60000 });
const read = (dir) => {
  try {
    return c.serversOf(JSON.parse(fs.readFileSync(lib.claudeJsonPath(dir), 'utf8')));
  } catch {
    return {}; // a login folder Claude has not written yet has no servers
  }
};

test('a server added to one throwaway account reaches the others, once, without touching what they have', { skip: !hasClaude && 'claude CLI not installed' }, () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'connectors-cli-'));
  const dirs = ['one', 'two', 'three'].map((n) => path.join(base, n));
  dirs.forEach((d) => fs.mkdirSync(d, { recursive: true }));
  try {
    const config = { type: 'stdio', command: 'node', args: ['-e', '0'] };
    run(dirs[0], c.addArgs('shared-demo', config));
    run(dirs[2], c.addArgs('only-three', { type: 'http', url: 'https://example.com/mcp' }));

    const view = () => dirs.map((d, i) => ({ key: String(i), servers: read(d) }));
    let handled = {};
    const first = c.plan(view(), handled);
    assert.deepEqual(first.map((x) => `${x.target}:${x.name}`).sort(), ['0:only-three', '1:only-three', '1:shared-demo', '2:shared-demo']);
    for (const x of first) run(dirs[Number(x.target)], c.addArgs(x.name, x.config));
    handled = c.remember(handled, view(), first);

    for (const d of dirs) assert.deepEqual(Object.keys(read(d)).sort(), ['only-three', 'shared-demo'], 'every account has both');
    assert.deepEqual(read(dirs[1])['shared-demo'].command, 'node', 'the settings arrived intact');
    assert.deepEqual(c.plan(view(), handled), [], 'a second pass has nothing to do');

    // Removing one on purpose is respected.
    run(dirs[1], ['mcp', 'remove', '--scope', 'user', 'shared-demo']);
    assert.ok(!('shared-demo' in read(dirs[1])));
    assert.deepEqual(c.plan(view(), handled), [], 'not brought back');
  } finally {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
