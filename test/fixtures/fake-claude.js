// Stands in for `claude -p` in the browser tool tests. Reads the prompt from stdin, then behaves as
// FAKE_MODE says: ok (echo the task), slow (wait FAKE_MS, then ok), maxturns, garbage, error.
// `node --test test/` also loads this file: without FAKE_CLAUDE it does nothing.
if (!process.env.FAKE_CLAUDE) return;
const mode = process.env.FAKE_MODE || 'ok';
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  const task = input.split('TASK:\n').pop().trim();
  const done = (j) => process.stdout.write('some banner\n' + JSON.stringify(j));
  if (mode === 'garbage') return process.stdout.write('not json at all');
  if (mode === 'error') return done({ type: 'result', subtype: 'success', is_error: true, result: 'Chrome extension is not connected', num_turns: 1, total_cost_usd: 0.001 });
  if (mode === 'blocked') return done({ type: 'result', subtype: 'success', is_error: false, result: 'BLOCKED: Browser extension is not connected', num_turns: 1, total_cost_usd: 0.01 });
  if (mode === 'maxturns') return done({ type: 'result', subtype: 'error_max_turns', is_error: true, num_turns: 3 });
  const ms = mode === 'slow' ? Number(process.env.FAKE_MS || 300) : 0;
  setTimeout(() => {
    if (process.env.FAKE_LOG) require('fs').appendFileSync(process.env.FAKE_LOG, `${task}|${process.env.CLAUDE_CONFIG_DIR}|${process.argv.slice(2).join(' ')}\n`);
    done({ type: 'result', subtype: 'success', is_error: false, result: `did: ${task}`, num_turns: 2, total_cost_usd: 0.0123 });
  }, ms);
});
