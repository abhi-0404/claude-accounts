const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const lib = require('../lib');

const s = (id, titles, cwd = 'D:\\p') => ({ id, title: titles[0], titles, cwd });

test('a tab named after the latest message finds its chat', () => {
  const chats = [s('new', ['Other chat']), s('mine', ['/takeover', 'what do I have to do? Restart all my VS Code and Hero'])];
  assert.equal(lib.matchTabs(['what do I have to do? Re…'], chats, 'D:\\p')[0].id, 'mine');
});

test('two tabs never get the same chat, and this project wins a tie', () => {
  const chats = [s('a', ['Fix the build'], 'D:\\other'), s('b', ['Fix the build']), s('c', ['Fix the build'])];
  const got = lib.matchTabs(['Fix the build', 'Fix the build'], chats, 'D:\\p').map((x) => x.id);
  assert.deepEqual(got, ['b', 'c']);
});

test('an unmatched tab gets the newest unused chat of this project; a new empty chat is left alone', () => {
  const chats = [s('x', ['Elsewhere'], 'D:\\other'), s('here', ['Something else'])];
  assert.equal(lib.matchTabs(['renamed by hand'], chats, 'D:\\p')[0].id, 'here');
  assert.deepEqual(lib.matchTabs(['Claude Code', 'New chat', ''], chats, 'D:\\p'), [null, null, null]);
  assert.equal(lib.matchTabs(['hi'], [s('h', ['hi there friend'])], 'D:\\q')[0].id, 'h', 'a short tab name still finds its chat by prefix');
  assert.equal(lib.matchTabs(['zzz'], [s('h', ['hi'])], 'D:\\q')[0], null, 'nothing of this project to guess');
});

test('the latest message is read from the end of a long chat', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ca-tabs-'));
  const f = path.join(dir, '11111111-1111-1111-1111-111111111111.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  let text = line({ type: 'user', cwd: 'D:\\p', message: { role: 'user', content: 'first question' } });
  text += line({ type: 'last-prompt', lastPrompt: 'early' });
  for (let i = 0; i < 4000; i += 1) text += line({ type: 'assistant', message: { content: 'x'.repeat(60) } });
  text += line({ type: 'last-prompt', lastPrompt: 'the newest   message' });
  fs.writeFileSync(f, text);
  const meta = await lib.readSessionMeta(f);
  assert.equal(meta.title, 'first question');
  assert.ok(meta.titles.includes('the newest message'));
});
