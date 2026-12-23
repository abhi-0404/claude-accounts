// Claude in Chrome always makes its tab group in a new window, and has no setting for it. Every later tab opens in
// the window that holds the group, so moving the group once, right after it is made, keeps all of them in the
// user's own window. Only a new group that is alone in its window is moved: one the user placed stays where it is.
const TITLE = 'Claude (MCP)';
// Claude puts a status mark before the title while it works and when it is done.
const isClaude = (g) => String(g.title || '').replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '') === TITLE;
const KEEP = 20; // windows and groups remembered

// One change at a time: events come in bursts, and each reads and writes the same state.
let queue = Promise.resolve();
const next = (f) => (queue = queue.then(f).catch(() => {}));
const load = async () => ({ focused: [], seen: [], ...(await chrome.storage.session.get(['focused', 'seen'])) });

const focus = (id) =>
  next(async () => {
    if (id === chrome.windows.WINDOW_ID_NONE) return;
    const { focused } = await load();
    await chrome.storage.session.set({ focused: [id, ...focused.filter((x) => x !== id)].slice(0, KEEP) });
  });

/** The user's window for a group: the one used last, of the same kind (incognito or not). */
async function targetFor(group) {
  const all = await chrome.windows.getAll({ windowTypes: ['normal'] });
  const from = all.find((w) => w.id === group.windowId);
  const { focused } = await load();
  const rank = (w) => (focused.includes(w.id) ? focused.indexOf(w.id) : KEEP);
  return all.filter((w) => from && w.id !== from.id && w.incognito === from.incognito).sort((a, b) => rank(a) - rank(b))[0];
}

/** Chrome refuses a move while the user drags a tab: tried again for a moment. */
async function move(id, windowId) {
  for (let left = 5; left > 0; left--) {
    try {
      return await chrome.tabGroups.move(id, { windowId, index: -1 });
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
}

const aloneInWindow = async (group) => (await chrome.tabs.query({ windowId: group.windowId })).every((t) => t.groupId === group.id);

const onGroup = (group) =>
  next(async () => {
    if (!isClaude(group)) return;
    const { seen } = await load();
    if (seen.includes(group.id)) return;
    await chrome.storage.session.set({ seen: [group.id, ...seen].slice(0, KEEP) });
    if (!(await aloneInWindow(group))) return;
    const to = await targetFor(group);
    if (to) await move(group.id, to.id);
  });

chrome.tabGroups.onCreated.addListener(onGroup);
chrome.tabGroups.onUpdated.addListener(onGroup);
chrome.windows.onFocusChanged.addListener(focus);

// Groups that exist when this is added may be in use: they are moved only with the button.
const start = () =>
  next(async () => {
    const { seen, focused } = await load();
    const now = (await chrome.tabGroups.query({})).filter(isClaude).map((g) => g.id);
    const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    await chrome.storage.session.set({ seen: [...new Set([...now, ...seen])].slice(0, KEEP), focused: focused.length || !last ? focused : [last.id] });
  });
chrome.runtime.onInstalled.addListener(start);
chrome.runtime.onStartup.addListener(start);

chrome.action.onClicked.addListener((tab) =>
  next(async () => {
    for (const g of (await chrome.tabGroups.query({})).filter(isClaude)) {
      if (g.windowId !== tab.windowId) await move(g.id, tab.windowId);
    }
  }));
