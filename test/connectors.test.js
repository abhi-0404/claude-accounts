const test = require('node:test');
const assert = require('node:assert/strict');
const c = require('../connectors');

const stdio = { type: 'stdio', command: 'npx', args: ['-y', 'some-server'], env: { KEY: 'x' } };
const http = { type: 'http', url: 'https://example.com/mcp' };

test('serversOf reads user-level servers and ignores anything else', () => {
  assert.deepEqual(c.serversOf({ mcpServers: { a: stdio, b: http } }), { a: stdio, b: http });
  assert.deepEqual(c.serversOf({}), {});
  assert.deepEqual(c.serversOf(null), {});
  assert.deepEqual(c.serversOf({ mcpServers: [1, 2] }), {});
  assert.deepEqual(c.serversOf({ mcpServers: { ok: stdio, bad: null, worse: 'x', arr: [] } }), { ok: stdio });
});

test('a server one account has is added to every account that lacks it', () => {
  const p = c.plan([{ key: 'work', servers: { files: stdio } }, { key: 'pro', servers: {} }, { key: 'studio', servers: {} }]);
  assert.deepEqual(p.map((x) => [x.target, x.name, x.from]), [['pro', 'files', 'work'], ['studio', 'files', 'work']]);
  assert.deepEqual(p[0].config, stdio);
});

test('servers spread both ways, and nothing is added where it already exists', () => {
  const p = c.plan([{ key: 'a', servers: { one: stdio } }, { key: 'b', servers: { two: http } }]);
  assert.deepEqual(p.map((x) => [x.target, x.name]).sort(), [['a', 'two'], ['b', 'one']]);
  assert.deepEqual(c.plan([{ key: 'a', servers: { one: stdio } }, { key: 'b', servers: { one: stdio } }]), []);
});

test('the same name with different settings is left alone (never overwritten)', () => {
  const p = c.plan([{ key: 'a', servers: { one: stdio } }, { key: 'b', servers: { one: http } }]);
  assert.deepEqual(p, []);
});

test('a server you removed on purpose is not brought back', () => {
  const accounts = [{ key: 'a', servers: { one: stdio } }, { key: 'b', servers: {} }];
  const first = c.plan(accounts);
  assert.equal(first.length, 1);
  const handled = c.remember({}, accounts, first); // it was offered to b, then you deleted it from b
  assert.deepEqual(c.plan(accounts, handled), [], 'not offered again');
  // A brand-new server is still offered.
  const more = [{ key: 'a', servers: { one: stdio, fresh: http } }, { key: 'b', servers: {} }];
  assert.deepEqual(c.plan(more, handled).map((x) => x.name), ['fresh']);
});

test('the first account in your list is the source, and nothing is planned for one account alone', () => {
  const p = c.plan([{ key: 'a', servers: { s: stdio } }, { key: 'b', servers: { s2: http } }, { key: 'c', servers: {} }]);
  assert.equal(p.find((x) => x.name === 's').from, 'a');
  assert.deepEqual(c.plan([{ key: 'only', servers: { s: stdio } }]), []);
  assert.deepEqual(c.plan([]), []);
});

test('the command is Claude\'s own add-json at user scope, with the settings as one JSON argument', () => {
  const args = c.addArgs('files', stdio);
  assert.deepEqual(args.slice(0, 4), ['mcp', 'add-json', '--scope', 'user']);
  assert.equal(args[4], 'files');
  assert.deepEqual(JSON.parse(args[5]), stdio);
});

test('only plain server names are passed on', () => {
  for (const ok of ['files', 'my-server', 'a.b_c1']) assert.equal(c.validName(ok), true, ok);
  for (const bad of ['', 'a b', 'x;rm', '--scope', 'a'.repeat(65), '$(x)', 'a\nb']) assert.equal(c.validName(bad), false, JSON.stringify(bad));
});
