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
