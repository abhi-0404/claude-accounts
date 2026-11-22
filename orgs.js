// Which account should continue a chat so that Claude's saved thinking in it stays usable.
//
// Claude signs the thinking it writes to the organization of the account that was signed in. Continue the
// chat from an account in another organization and Claude cannot reuse that thinking ("Claude can't use
// thinking from another organization"): the messages, files and results are all still there, but the
// thinking is written again, the prompt cache starts cold, so the first replies are slower and cost more
// tokens. Accounts in the same organization do not have this problem. Pure logic, so it can be tested.

/**
 * accounts: [{ key, label, accountId, orgId, signedIn }]; owners: ids of the accounts that ran the chat;
 * active: the account that would continue it.
 * Returns { cross, owner }: cross is true only when we are sure the chat's thinking would be lost.
 */
function crossOrganization(owners, accounts, active) {
  const ids = new Set((owners || []).map((x) => String(x).toLowerCase()));
  if (!active || !ids.size) return { cross: false, owner: null };
  const ran = accounts.filter((a) => a.accountId && ids.has(String(a.accountId).toLowerCase()));
  if (!ran.length) return { cross: false, owner: null }; // the account that ran it is not in the list: nothing to offer
  const sameOrg = (a) => a.key === active.key || (a.orgId && active.orgId && a.orgId === active.orgId);
  if (ran.some(sameOrg)) return { cross: false, owner: null };
  if (!active.orgId || ran.every((a) => !a.orgId)) return { cross: false, owner: null }; // cannot tell: do not interrupt
  const owner = ran.find((a) => a.signedIn && a.orgId) || null;
  return { cross: Boolean(owner), owner };
}

module.exports = { crossOrganization };
