// The phone page: pair once, then pick a project (it opens on that project's account), chat, and switch
// accounts with one tap. Talks only to the laptop that served it. No framework, no outside files.
(function () {
  'use strict';
  const KEY = 'claudeAccountsKey';
  const $ = (id) => document.getElementById(id);
  const view = $('view');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const md = (text, codes) => (window.md ? window.md.render(text, { codes }) : esc(text).replace(/\n/g, '<br>'));

  let state = { accounts: [], projects: [], open: [] };
  let screen = 'home';
  let project = null; // { cwd, name, account }
  let chat = null; // info from the laptop
  let after = 0;
  let polling = 0; // bumps to cancel an old poll loop
  const blocks = new Map(); // block id -> { el, text, kind }
  const tools = new Map(); // tool id -> element
  const perms = new Map(); // request id -> element

  // ---------- talking to the laptop ----------

  async function api(path, body) {
    const opts = { headers: { 'X-Key': localStorage.getItem(KEY) || '' } };
    if (body !== undefined) {
      opts.method = 'POST';
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const r = await fetch(path, opts);
    let data = {};
    try {
      data = await r.json();
    } catch {
      // not JSON
    }
    if (r.status === 401 && path !== '/api/pair') {
      localStorage.removeItem(KEY);
      showPair();
      throw new Error('Not paired');
    }
    if (!r.ok) throw new Error(data.error || `Error ${r.status}`);
    return data;
  }

  const pct = (n) => (n == null ? '?' : `${n}%`);
  const barClass = (n) => (n >= 85 ? 'high' : n >= 60 ? 'mid' : '');
  // A meter bar; with a split, your part keeps the level color and the others' part has its own.
  const bar = (n, split) => {
    const w = Math.min(100, n || 0);
    if (!split) return `<div class="bar"><i class="${barClass(n)}" style="width:${w}%"></i></div>`;
    const mine = Math.min(100, split.mine);
    return `<div class="bar split" title="You (this PC): ${split.mine}%&#10;Others (elsewhere): ${split.others}%&#10;Estimated from when this PC was active."><i class="${barClass(n)}" style="width:${mine}%"></i><i class="others" style="width:${Math.max(0, Math.min(100 - mine, split.others))}%"></i></div>`;
  };
  const othersTag = (split) => (split ? ` <span class="others-tag"><i></i>${split.others}% others</span>` : '');
  const ago = (ms) => {
    if (!ms) return '';
    const m = Math.round((Date.now() - ms) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return `${m} min ago`;
    const h = Math.round(m / 60);
    if (h < 24) return `${h} h ago`;
    return `${Math.round(h / 24)} d ago`;
  };
  const resetIn = (iso) => {
    if (!iso) return '';
    const ms = new Date(iso).getTime() - Date.now();
    if (!(ms > 0)) return 'resetting';
    if (ms < 36e5) return `resets in ${Math.min(59, Math.ceil(ms / 6e4))} min`; // under an hour: minutes, never "1 h"
    return `resets in ${Math.round(ms / 36e5)} h`;
  };
  const acctLabel = (key) => (state.accounts.find((a) => a.key === key) || {}).label || 'No account';
  const acctOptions = (selected) =>
    state.accounts
      .map((a) => `<option value="${esc(a.key)}"${a.key === selected ? ' selected' : ''}${a.signedIn ? '' : ' disabled'}>${esc(a.label)}${a.signedIn ? ` · 5h ${pct(a.session)} · wk ${pct(a.weekly)}` : ' (signed out)'}</option>`)
      .join('');

  function header(title, sub, back, account) {
    $('title').textContent = title;
    $('sub').textContent = sub || '';
    $('back').hidden = !back;
    const sel = $('acct');
    sel.hidden = !account;
    if (account) sel.innerHTML = acctOptions(account);
  }

  // ---------- pairing ----------

  function showPair(msg) {
    polling += 1;
    screen = 'pair';
    header('Claude Accounts', 'Pair this phone', false);
    $('composer').hidden = true;
    view.innerHTML = `<div class="pair">
      <p>On the laptop, in VS Code, run <b>Claude Accounts: Pair Phone</b>. Type the 6-digit code here.</p>
      <input id="code" inputmode="numeric" autocomplete="one-time-code" maxlength="6" pattern="[0-9]*" placeholder="000000">
      <button class="primary" id="pairBtn">Pair</button>
      <p class="small" id="pairMsg">${esc(msg || 'You pair once. This phone then stays paired.')}</p></div>`;
    const go = async () => {
      try {
        const r = await api('/api/pair', { code: $('code').value.trim() });
        localStorage.setItem(KEY, r.key);
        showHome();
      } catch (e) {
        $('pairMsg').textContent = e.message;
      }
    };
    $('pairBtn').onclick = go;
    $('code').addEventListener('input', () => {
      if (/^\d{6}$/.test($('code').value)) go();
    });
  }

  // ---------- home: accounts and projects ----------

  async function showHome() {
    polling += 1;
    screen = 'home';
    chat = null;
    $('composer').hidden = true;
    header('Claude Accounts', 'Loading...', false);
    try {
      state = await api('/api/state');
    } catch (e) {
      if (e.message !== 'Not paired') view.innerHTML = `<div class="error">${esc(e.message)}</div><button class="primary" id="retry">Try again</button>`;
      const r = $('retry');
      if (r) r.onclick = showHome;
      return;
    }
    header('Claude Accounts', state.machine, false);
    const accts = state.accounts
      .map(
        (a) => `<div class="card acct${a.signedIn ? '' : ' out'}"><div class="name">${esc(a.label)}</div>
        ${a.signedIn ? `<div class="small">5-hour ${pct(a.session)} ${esc(resetIn(a.sessionResetsAt))}${othersTag(a.sessionSplit)}</div>${bar(a.session, a.sessionSplit)}
        <div class="small">Week ${pct(a.weekly)}${othersTag(a.weeklySplit)}</div>${bar(a.weekly, a.weeklySplit)}` : '<div class="small">Signed out</div>'}</div>`
      )
      .join('');
    const open = state.open
      .map((c, i) => `<button class="row" data-open="${i}"><div class="grow"><div class="name">${esc(c.title)}</div><div class="meta">${esc(c.folder)}</div></div><span class="chip">${esc(c.accountLabel)}</span></button>`)
      .join('');
    const projects = state.projects
      .map((p, i) => `<button class="row" data-project="${i}"><div class="grow"><div class="name">${esc(p.name)}</div><div class="meta">${p.chats} chats · ${esc(ago(p.lastAt))}</div></div><span class="chip">${esc(acctLabel(p.account))}</span></button>`)
      .join('');
    view.innerHTML = `${open ? `<h2>Open chats</h2>${open}` : ''}<h2>Projects</h2>${projects || '<div class="empty">No projects yet. Chat once in VS Code first.</div>'}<h2>Accounts</h2><div class="accounts">${accts}</div>`;
    view.querySelectorAll('[data-project]').forEach((b) => (b.onclick = () => showProject(state.projects[Number(b.dataset.project)])));
    view.querySelectorAll('[data-open]').forEach((b) => (b.onclick = () => openChat(state.open[Number(b.dataset.open)])));
  }

  // ---------- one project: its account and chats ----------

  async function showProject(p) {
    polling += 1;
    screen = 'project';
    project = p;
    $('composer').hidden = true;
    header(p.name, p.cwd, true, p.account);
    view.innerHTML = '<div class="empty">Loading...</div>';
    let r;
    try {
      r = await api(`/api/chats?cwd=${encodeURIComponent(p.cwd)}`);
    } catch (e) {
      view.innerHTML = `<div class="error">${esc(e.message)}</div>`;
      return;
    }
    project.account = r.account;
    $('acct').innerHTML = acctOptions(r.account);
    const rows = r.chats.map((c, i) => `<button class="row" data-chat="${i}"><div class="grow"><div class="name">${esc(c.title)}</div><div class="meta">${esc(ago(c.at))}</div></div></button>`).join('');
    view.innerHTML = `<p class="small">This project uses <b>${esc(acctLabel(r.account))}</b>. Change it at the top right; the choice is remembered.</p>
      <button class="primary" id="newChat">New chat</button><h2>Recent chats</h2>${rows || '<div class="empty">No chats here yet.</div>'}`;
    $('newChat').onclick = () => openChat({ cwd: p.cwd });
    view.querySelectorAll('[data-chat]').forEach((b) => (b.onclick = () => openChat({ cwd: p.cwd, sessionId: r.chats[Number(b.dataset.chat)].id })));
  }

  // ---------- a chat ----------

  async function openChat(c) {
    try {
      chat = c.id ? c : await api('/api/open', { cwd: c.cwd, sessionId: c.sessionId || '' });
    } catch (e) {
      alert(e.message);
      return;
    }
    screen = 'chat';
    after = 0;
    blocks.clear();
    tools.clear();
    perms.clear();
    header(chat.title, `${chat.folder}`, true, chat.account);
    view.innerHTML = '<div id="log"></div><div id="typing" class="typing" hidden>Claude is working...</div>';
    $('composer').hidden = false;
    setBusy(chat.busy);
    poll(++polling);
  }

  const log = () => $('log');
  const scrollDown = () => {
    const nearBottom = view.scrollHeight - view.scrollTop - view.clientHeight < 200;
    if (nearBottom) view.scrollTop = view.scrollHeight;
  };

  function setBusy(busy) {
    $('sendBtn').hidden = busy;
    $('stopBtn').hidden = !busy;
    const t = $('typing');
    if (t) t.hidden = !busy;
  }

  async function poll(me) {
    while (me === polling && screen === 'chat') {
      try {
        const r = await api(`/api/events?chat=${encodeURIComponent(chat.id)}&after=${after}`);
        if (me !== polling) return;
        chat = r.chat;
        $('title').textContent = chat.title;
        for (const { seq, ev } of r.events) {
          after = seq;
          render(ev);
        }
        scrollDown();
      } catch (e) {
        if (me !== polling) return;
        if (/closed/i.test(e.message)) {
          add('error', esc(`${e.message}`));
          return;
        }
        await new Promise((res) => setTimeout(res, 3000)); // laptop asleep or network gone: keep trying
      }
    }
  }

  function add(cls, html) {
    const el = document.createElement('div');
    el.className = cls;
    el.innerHTML = html;
    log().appendChild(el);
    return el;
  }

  function toolLine(name, input) {
    const i = input || {};
    const v = i.command || i.file_path || i.path || i.pattern || i.url || i.description || '';
    return `${name}${v ? `: ${String(v).slice(0, 120)}` : ''}`;
  }

  function render(ev) {
    switch (ev.t) {
      case 'user':
        add('msg user', esc(ev.text));
        break;
      case 'block': {
        const el = add(`msg ${ev.kind === 'thinking' ? 'thinking' : 'text'}`, '');
        blocks.set(ev.id, { el, text: '', kind: ev.kind });
        break;
      }
      case 'delta': {
        const b = blocks.get(ev.id);
        if (!b) break;
        b.text += ev.text;
        if (b.kind === 'thinking') b.el.textContent = b.text;
        else {
          b.codes = [];
          b.el.innerHTML = md(b.text, b.codes);
          b.el.querySelectorAll('[data-copy]').forEach((btn) => {
            btn.onclick = () => {
              const t = b.codes[Number(btn.dataset.copy)];
              if (navigator.clipboard && t != null) navigator.clipboard.writeText(t).then(() => (btn.textContent = 'Copied'), () => {});
            };
          });
        }
        break;
      }
      case 'tool':
        tools.set(ev.id, add('tool', esc(toolLine(ev.name, ev.input))));
        break;
      case 'toolResult': {
        const el = tools.get(ev.id);
        if (el && ev.isError) el.classList.add('err');
        break;
      }
      case 'permission': {
        const el = add('perm', `<div><b>Claude wants to use ${esc(ev.tool)}</b></div>${ev.description ? `<div class="small">${esc(ev.description)}</div>` : ''}
          <div class="what">${esc(toolLine('', ev.input).replace(/^: /, '') || JSON.stringify(ev.input).slice(0, 400))}</div>
          <div class="btns"><button class="yes" data-d="allow">Allow</button>${ev.suggestions && ev.suggestions.length ? '<button data-d="always">Always</button>' : ''}<button data-d="deny">Deny</button></div>`);
        perms.set(ev.requestId, el);
        el.querySelectorAll('button').forEach((b) => (b.onclick = () => api('/api/permission', { chat: chat.id, requestId: ev.requestId, decision: b.dataset.d }).catch((e) => alert(e.message))));
        if (navigator.vibrate) navigator.vibrate(150);
        break;
      }
      case 'answered':
      case 'permissionCancel': {
        const el = perms.get(ev.requestId);
        if (el) {
          el.className = 'note';
          el.textContent = ev.t === 'answered' ? (ev.decision === 'deny' ? 'Denied' : 'Allowed') : 'No longer needed';
        }
        break;
      }
      case 'busy':
        setBusy(ev.busy);
        break;
      case 'note':
        add('note', esc(ev.text));
        break;
      case 'error':
        add('error', esc(ev.text));
        break;
      case 'done':
        if (ev.limit) {
          const el = add('limit', `<div><b>This account is out of limit.</b></div><div class="small">${esc(ev.text)}</div><div class="small">Pick another account at the top right, then send your message again.</div>`);
          el.scrollIntoView();
        } else if (!ev.ok && ev.text) add('error', esc(ev.text));
        break;
      default:
        break;
    }
  }

  async function sendText() {
    const text = $('input').value;
    if (!text.trim() || !chat) return;
    $('input').value = '';
    grow();
    try {
      await api('/api/send', { chat: chat.id, text });
    } catch (e) {
      $('input').value = text;
    }
  }

  function grow() {
    const t = $('input');
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`;
  }

  // ---------- wiring ----------

  $('sendBtn').onclick = sendText;
  $('stopBtn').onclick = () => chat && api('/api/stop', { chat: chat.id }).catch(() => {});
  $('input').addEventListener('input', grow);
  $('back').onclick = () => {
    if (screen === 'chat' && project && project.cwd === chat.cwd) showProject(project);
    else showHome();
  };
  $('acct').onchange = async () => {
    const key = $('acct').value;
    try {
      if (screen === 'chat') {
        await api('/api/account', { chat: chat.id, account: key });
        if (chat) chat.account = key;
      } else if (screen === 'project' && project) {
        await api('/api/project-account', { cwd: project.cwd, account: key });
        project.account = key;
        showProject(project);
      }
    } catch (e) {
      alert(e.message);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && screen === 'home') showHome();
  });

  if (localStorage.getItem(KEY)) showHome();
  else showPair();
})();
