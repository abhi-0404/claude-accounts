// Stands in for `claude --claude-in-chrome-mcp`. FAKE_BROWSERS: JSON { "<last part of the login folder>": [browsers] }.
// `node --test test/` also loads this file: without FAKE_BROWSERS it does nothing.
if (!process.env.FAKE_BROWSERS) return;
const fs = require('fs');
const mine = JSON.parse(process.env.FAKE_BROWSERS)[require('path').basename(process.env.CLAUDE_CONFIG_DIR || '')] || [];
if (process.env.FAKE_SPAWNS) fs.appendFileSync(process.env.FAKE_SPAWNS, require('path').basename(process.env.CLAUDE_CONFIG_DIR) + '\n');
// FAKE_GROUP: a file with the one tab group every bridge sees, as in Chrome: when its first tab closes, the group is gone.
const NO_GROUP = 'No MCP tab group exists. Use tabs_context_mcp with createIfEmpty: true first to create a group.';
function group(name, args) {
  const lock = process.env.FAKE_GROUP + '.lock';
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try {
    const g = fs.existsSync(process.env.FAKE_GROUP) ? JSON.parse(fs.readFileSync(process.env.FAKE_GROUP, 'utf8')) : { next: 1, tabs: [] };
    const list = () => JSON.stringify({ availableTabs: g.tabs.map((x) => ({ tabId: x.id, url: x.url })) });
    const add = () => g.tabs.push({ id: g.next, url: '' }) && g.next++;
    const answer = () => {
      if (name === 'tabs_context_mcp') {
        if (!g.tabs.length && !args.createIfEmpty) return text('No MCP tab groups found.');
        if (!g.tabs.length) add();
        return text(list());
      }
      if (name === 'tabs_create_mcp') return g.tabs.length ? text(`Created new tab. Tab ID: ${add()}`) : { ...text(NO_GROUP), isError: true };
      if (name === 'browser_batch') {
        const done = [];
        for (const a of args.actions) {
          if (a.name === 'lose') g.tabs = [];
          else if (!g.tabs.some((x) => x.id === Number(a.input.tabId))) return { ...text([...done, `Tab ${a.input.tabId} is not in Claude's tab group for this session.`].join('\n')), isError: true };
          else if (a.name === 'navigate') g.tabs.find((x) => x.id === Number(a.input.tabId)).url = a.input.url;
          done.push(`${a.name} done`);
        }
        return text(done.join('\n'));
      }
      const tab = args.tabId === undefined ? g.tabs[0] : g.tabs.find((x) => x.id === Number(args.tabId)); // like Chrome: the first one by default
      if (!tab) return { ...text(`Tab ${args.tabId} is not in Claude's tab group for this session.`), isError: true };
      if (name === 'tabs_close_mcp') g.tabs = tab === g.tabs[0] ? [] : g.tabs.filter((x) => x !== tab);
      if (name === 'navigate') tab.url = args.url;
      return text(`${name} on tab ${tab.id} at ${tab.url}`);
    };
    const r = answer();
    fs.writeFileSync(process.env.FAKE_GROUP, JSON.stringify(g));
    return r;
  } finally {
    fs.rmdirSync(lock);
  }
}
let selected = null;
let used = false;
let made = 0;
let buf = '';
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
const text = (t) => ({ content: [{ type: 'text', text: t }] });
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) !== -1) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    if (m.id === undefined) continue;
    const reply = (result) => send({ jsonrpc: '2.0', id: m.id, result });
    if (m.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: {} });
    else if (m.method === 'tools/list') reply({ tools: ['navigate', 'browser_batch', 'select_browser', 'list_connected_browsers', 'switch_browser'].map((name) => ({ name, description: name, inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: [] } })) });
    else if (m.params.name === 'list_connected_browsers') {
      // Like the real one: which is in use, and with several browsers a second block of plain text.
      if (process.env.FAKE_AUTOPICK && used && !fs.existsSync(process.env.FAKE_AUTOPICK)) {
        fs.writeFileSync(process.env.FAKE_AUTOPICK, '');
        selected = 'picked-by-itself';
      }
      const gone = process.env.FAKE_GONE && fs.existsSync(process.env.FAKE_GONE) ? fs.readFileSync(process.env.FAKE_GONE, 'utf8') : '';
      const list = mine.filter((b) => b.deviceId !== gone).map((b) => ({ ...b, inUse: b.deviceId === selected }));
      const r = text(JSON.stringify(list));
      if (mine.length > 1) r.content.push({ type: 'text', text: 'Several browsers: ask the user.' });
      reply(r);
    }
    else if (m.params.name === 'select_browser') {
      selected = m.params.arguments.deviceId;
      reply(text('ok'));
    } else if (process.env.FAKE_GROUP) reply(group(m.params.name, m.params.arguments));
    else if (m.params.name === 'tabs_context_mcp') reply(text('{"tabId": 7}'));
    else if (m.params.name === 'tabs_create_mcp') reply(text(`Created new tab. Tab ID: ${process.pid}${++made}\n\nTab Context:\n- Available tabs:\n  tabId 7: "x"`));
    else if (m.params.name === 'browser_batch' && process.env.FAKE_BATCH) reply(text('Created new tab. Tab ID: 555'));
    else if (m.params.name === 'slow_call') {
      // like a call that renews the login first
      const from = Date.now();
      setTimeout(() => {
        if (process.env.FAKE_SLOW) fs.appendFileSync(process.env.FAKE_SLOW, `${from} ${Date.now()}\n`);
        reply(text('slow done'));
      }, Number(process.env.FAKE_SLOW_MS) || 400);
    }
    else {
      used = true;
      reply(text(`${m.params.name} on ${selected} ${JSON.stringify(m.params.arguments)}`));
    }
  }
});
// FAKE_FINISH: like a bridge finishing a renewal after its input ended, then saying so in that file.
process.stdin.on('end', () => {
  if (!process.env.FAKE_FINISH) return process.exit(0);
  return setTimeout(() => {
    fs.writeFileSync(process.env.FAKE_FINISH, 'finished');
    process.exit(0);
  }, 500);
});
