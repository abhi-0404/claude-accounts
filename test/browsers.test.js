const test = require('node:test');
const assert = require('node:assert/strict');
const { rows } = require('../browsers');

test('the view shows every browser, who it is signed in as, and all its linked accounts', () => {
  const accounts = [{ label: 'Kaya', dir: 'D:\\k' }, { label: 'Abhi', dir: 'D:\\a' }];
  const found = [{ owner: 'D:\\k', ownerLabel: 'Kaya', deviceId: '1', name: 'Work' }];
  const links = [{ account: 'd:/a', owner: 'd:/k/', deviceId: '1', name: 'Work' }, { account: 'D:\\k', owner: 'D:\\k', deviceId: '1', name: 'Work' }, { account: 'D:\\a', owner: 'D:\\a', deviceId: '2', name: 'Home' }];
  const r = rows(found, links, accounts, (b) => (b.deviceId === '1' ? 'Abhi' : null));
  assert.deepEqual(r.map((b) => [b.name, b.connected, b.ownerLabel, b.usedBy, b.links.map((l) => l.label)]), [['Work', true, 'Kaya', 'Abhi', ['Abhi', 'Kaya']], ['Home', false, 'Abhi', null, ['Abhi']]]);
});

test('a linked browser of an idle login is shown as not checked, not as closed', () => {
  const accounts = [{ label: 'Kaya', dir: 'D:\\k' }, { label: 'Abhi', dir: 'D:\\a' }];
  const links = [{ account: 'D:\\a', owner: 'D:\\k', deviceId: '1', name: 'Work' }, { account: 'D:\\k', owner: 'D:\\a', deviceId: '2', name: 'Home' }];
  const r = rows([], links, accounts, () => null, (dir) => dir === 'D:\\k');
  assert.deepEqual(r.map((b) => [b.name, b.connected, Boolean(b.idle)]), [['Work', false, true], ['Home', false, false]]);
});

test('each owner that was not asked says why: idle, renews soon, signed out, being updated', () => {
  const { notAsked } = require('../browsers');
  const accounts = [{ label: 'Kaya', dir: 'D:\\k' }, { label: 'Abhi', dir: 'D:\\a' }];
  const links = [{ account: 'D:\\a', owner: 'D:\\k', deviceId: '1', name: 'Work' }, { account: 'D:\\k', owner: 'D:\\a', deviceId: '2', name: 'Home' }];
  const why = new Map([['D:\\k', 'empty'], ['D:\\a', 'soon']]);
  const r = rows([], links, accounts, () => null, (dir) => why.get(dir) || '');
  assert.deepEqual(r.map((b) => [b.name, b.idle]), [['Work', 'empty'], ['Home', 'soon']]);
  assert.equal(notAsked('empty'), 'not checked (signed out)');
  assert.equal(notAsked('busy'), 'not checked (login being updated)');
  assert.equal(notAsked('soon'), 'not checked (login renews soon)');
  assert.equal(notAsked('idle'), 'not checked (login idle)');
});
