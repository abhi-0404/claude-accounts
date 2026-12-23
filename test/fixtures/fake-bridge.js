// Stands in for `claude --claude-in-chrome-mcp`. FAKE_BROWSERS: JSON { "<last part of the login folder>": [browsers] }.
// `node --test test/` also loads this file: without FAKE_BROWSERS it does nothing.
if (!process.env.FAKE_BROWSERS) return;
const fs = require('fs');
const mine = JSON.parse(process.env.FAKE_BROWSERS)[require('path').basename(process.env.CLAUDE_CONFIG_DIR || '')] || [];
if (process.env.FAKE_SPAWNS) fs.appendFileSync(process.env.FAKE_SPAWNS, require('path').basename(process.env.CLAUDE_CONFIG_DIR) + '\n');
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
    } else if (m.params.name === 'tabs_context_mcp') reply(text('{"tabId": 7}'));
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
