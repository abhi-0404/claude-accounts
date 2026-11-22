const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../context');

test('the run can only read, uses a cheap model and saves nothing', () => {
  const a = c.args();
  assert.equal(a[0], '-p');
  assert.equal(a[a.indexOf('--model') + 1], 'haiku');
  const i = a.indexOf('--allowedTools');
  assert.deepEqual(a.slice(i + 1, i + 4), ['Read', 'Glob', 'Grep'], 'read-only tools only');
  assert.ok(a.includes('--no-session-persistence'));
  assert.ok(!a.some((x) => /^(Write|Edit|Bash)$/.test(x)), 'no way to change anything');
});

test('the prompt asks for a short, factual file with the sections a new chat needs', () => {
  const p = c.prompt();
  for (const s of ['What this is', 'Layout', 'Run, test, build', 'Conventions', 'Current focus', 'Do not']) assert.match(p, new RegExp(s), s);
  assert.match(p, /at most 40 lines/);
  assert.match(p, /Only facts|only facts/i);
  assert.match(p, /no secrets/);
  assert.doesNotMatch(p, /[–—]/, 'no long dashes');
});

test('the output is read safely: fences removed, too short or broken answers refused, length capped', () => {
  const body = '# Shop API\n\n## What this is\nAn orders service.\n\n## Run, test, build\n`pnpm test`\n'.padEnd(200, '.');
  assert.equal(c.parse(JSON.stringify({ result: body })).text, `${body.trim()}\n`);
  assert.equal(c.parse(JSON.stringify({ result: '```markdown\n' + body + '\n```' })).text, `${body.trim()}\n`);
  assert.match(c.parse(JSON.stringify({ result: 'ok' })).error, /too short/);
  assert.match(c.parse(JSON.stringify({ is_error: true, result: 'Credit balance is too low' })).error, /Credit balance/);
  assert.match(c.parse('garbage').error, /unreadable/);
  const long = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
  assert.ok(c.parse(JSON.stringify({ result: long })).text.split('\n').length <= c.MAX_LINES + 17);
});

test('an existing notes file is judged by what it costs in every chat', () => {
  assert.deepEqual(c.assess('# Small\nA few lines.\n'), { tokens: 6, lines: 3, long: false });
  const big = 'word '.repeat(2500);
  assert.equal(c.assess(big).long, true);
  assert.equal(c.assess('x\n'.repeat(130)).long, true, 'many lines');
  assert.equal(c.assess('').long, false);
  assert.equal(c.assess(undefined).tokens, 0);
});
