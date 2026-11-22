const test = require('node:test');
const assert = require('node:assert/strict');
const { crossOrganization } = require('../orgs');

const acct = (key, accountId, orgId, signedIn = true) => ({ key, label: key, accountId, orgId, signedIn });
const work = acct('work', 'id-work', 'org-team');
const teammate = acct('teammate', 'id-mate', 'org-team');
const pro = acct('pro', 'id-pro', 'org-pro');
const pro2 = acct('pro2', 'id-pro2', 'org-pro2');
const all = [work, teammate, pro, pro2];

test('same account, or another account in the same organization: nothing to warn about', () => {
  assert.equal(crossOrganization(['id-work'], all, work).cross, false);
  assert.equal(crossOrganization(['id-work'], all, teammate).cross, false, 'two team accounts share an organization');
});

test('a chat written in another organization offers its own account', () => {
  const r = crossOrganization(['id-work'], all, pro);
  assert.equal(r.cross, true);
  assert.equal(r.owner.key, 'work');
});

test('a chat run by several accounts is fine when one of them shares the organization', () => {
  assert.equal(crossOrganization(['id-work', 'id-pro'], all, pro).cross, false);
  const r = crossOrganization(['id-work', 'id-pro'], all, pro2);
  assert.equal(r.cross, true);
  assert.equal(r.owner.key, 'work', 'the first signed-in account that ran it');
});

test('when we cannot be sure, we do not interrupt', () => {
  assert.equal(crossOrganization([], all, pro).cross, false, 'no record of who ran it');
  assert.equal(crossOrganization(['id-gone'], all, pro).cross, false, 'the account is not in the list any more');
  assert.equal(crossOrganization(['id-work'], all, acct('x', 'id-x', '')).cross, false, 'unknown organization of this account');
  assert.equal(crossOrganization(['id-work'], [acct('work', 'id-work', ''), pro], pro).cross, false, 'unknown organization of the owner');
  assert.equal(crossOrganization(['id-work'], [acct('work', 'id-work', 'org-team', false), pro], pro).cross, false, 'the owner is signed out: nothing to offer');
  assert.equal(crossOrganization(undefined, all, undefined).cross, false);
});

test('ids are compared case-insensitively', () => {
  assert.equal(crossOrganization(['ID-WORK'], all, pro).cross, true);
});
