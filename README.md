# Claude Accounts

Use more than one Claude Code account in VS Code. Chat with Claude in its own tab, see each account's 5-hour and weekly usage at a glance, switch with one click (no reload), and open your chats and projects from one panel.

Runs on its own: it needs only Claude Code itself (the `claude` command), no other extension. If the [Claude Code](https://marketplace.visualstudio.com/items?itemName=anthropic.claude-code) extension is installed, it can open chats there instead (`claudeAccounts.openChatsIn`), and switching accounts moves it over too.


<p align="center"><img src="https://raw.githubusercontent.com/abhi-0404/claude-accounts/main/docs/media/hero.png" alt="Claude Accounts in VS Code: the accounts panel on the left and a chat tab on the right" width="900"></p>

## See it in action

### Switch accounts in one click

<img src="https://raw.githubusercontent.com/abhi-0404/claude-accounts/main/docs/media/switch-accounts.gif" alt="Animation: every account with its 5-hour and weekly usage, switched with one click, no reload" width="520">

Every account with its 5-hour and weekly usage. **Switch** moves Claude in this window to that account without reloading VS Code, and the details below follow the account you pick. A bell warns before a week of usage goes unused.

### Chats and projects, filtered to the account

<img src="https://raw.githubusercontent.com/abhi-0404/claude-accounts/main/docs/media/chats-projects.gif" alt="Animation: chats grouped by project, the all accounts switch, the projects tab and search" width="360">

Chats are grouped by project and fold away. By default you see the selected account's chats; one switch shows every account's, marked with small badges.

### Usage and history you can read at a glance

<img src="https://raw.githubusercontent.com/abhi-0404/claude-accounts/main/docs/media/usage-history.gif" alt="Animation: the weekly usage line, hovering a 5-hour session, zooming, going back a week and the models tab" width="360">

A smooth weekly line over your 5-hour session bars. Hover the line for the number, hover a bar for that session, zoom, go back week by week, or switch to monthly. The Models tab lists every model you have used.

### A chat tab of its own

<img src="https://raw.githubusercontent.com/abhi-0404/claude-accounts/main/docs/media/chat-tab.gif" alt="Animation: a new chat tab streaming a reply with tool calls and an edit permission prompt" width="900">

Streaming replies with markdown, one-line tool calls you can expand, and a permission card for every edit. No other extension needed.

## Getting started

1. Install the extension and open **Claude Accounts** in the activity bar.
2. Your current Claude login shows up as the first account. If it says **Sign in**, click it and finish in the browser.
3. Have another account (for example work and personal)? Click **+**, pick **Sign in with another Claude account**, and give it a name.

That's it. Click **Switch** on any account to make Claude use it.

## The panel

From most to least used:

| Section | What it does |
|---|---|
| **Accounts** | Every account with its 5-hour and weekly usage. **Switch** moves Claude in this window to that account without reloading VS Code; other windows keep theirs. Drag to reorder. Right-click for sign out, usage page and more. |
| **Chats & projects** | **New session** opens a fresh chat tab with the selected account. **Chats** lists the chats that account ran, grouped by project (the open folder first); click one to continue it. **Projects** lists the folders that account worked in; click one to open it. Switch to **All** to see every account's chats or projects, each marked with the accounts that ran it. Search, and delete a chat (it goes to the trash). A green dot marks a chat running right now. |
| **Usage** | The selected account's 5-hour and weekly limits with when they reset, and extra credits; the header shows how fresh the numbers are, with a refresh button. Usage also refreshes by itself every 30 seconds while the panel is open and the window is focused, and right away when you pick another account. **History & models** (folded) shows one frame at a time, **Weekly** or **Monthly** (a month draws the weekly limit as a saw-tooth that starts again at each reset): a smooth line of the weekly limit over its 5-hour session bars, dotted lines at the two resets, and a marker at now. Move the mouse onto the line to read it, or onto a bar to see that session's use; use the arrows or drag the chart for earlier weeks, and zoom with + and -. Models shows token share per model. |

## The chat tab

Click a chat or **New session** in the panel (or run **Claude Accounts: New Session**). The tab runs Claude Code with the account in use, in the chat's own folder:

- Replies stream in with markdown and code blocks (hover a block to copy it). Tool calls are one quiet line each; click to see the command, the edit or the output.
- When Claude asks to use a tool you choose **Allow**, **Always allow** or **Deny**, or type what it should do instead.
- **Stop** (or Esc) interrupts the reply. Pick the model and whether edits need asking in the input bar.
- Attach the open file or the selected lines with the two buttons left of the model.
- Switching accounts moves an open chat over after its current reply. Usage updates after every reply, on any platform.

### Weekly reminders and session windows

If an account is likely to leave a good part of its weekly limit unused, a bell appears next to its name. With that account selected, the Usage section shows a card that folds to one line (click it to open or close; your choice is remembered; a clock badge shows how many auto-starts are set).

Its header gives the advice, for example **"Aim for 60% per session"** (how much of each session to use to finish the week). Open, it shows a small timeline from now to the weekly reset: each box is one 5-hour session, placed between its start and end times and filled to the aim. Hover a box for that session and what it adds to the week; the info icon explains why (your usual pace, where that pace ends, the best case). **Start now** opens a new session. A notification is rare: at most one reminder and one final alert per account and week, never while you are using that account, never within hours of another, and only in one window. The notification has a **Mute Reminders** button, or turn it off with `claudeAccounts.weeklyReminders`.

**Auto-start (optional):** click a future window to schedule it. At its start time, if no window is running, the extension sends one tiny message ("hi") with the cheapest model (Haiku) and nothing saved to your chat list, so the window begins on time even if you forget. The schedule then removes itself. It runs while VS Code is open; if VS Code was closed at that time, the schedule is dropped and you are told. Click the window again to cancel.

When the bell shows, every window left before the reset is ticked for you. Untick the ones you don't want; an unticked window stays unticked. There is no limit on how many can be set. A ticked window never wastes usage: if a session is already running when it comes due, nothing is sent. Turn this off with the setting `claudeAccounts.autoStartOnAlert`.

**Where to see what is scheduled:** a clock in the status bar (the next time, and "+2" for more; hover for the list, click to cancel), the clock badge on the card, and the command **Claude Accounts: Show Scheduled Auto-Starts**. Schedules and the usage history are kept in one local folder shared by every editor on this PC (`claude-accounts-data` in the shared home when one is set, else `~/.claude-accounts/.data`), so VS Code and Kiro show the same. Refreshing the panel, switching accounts or reloading the window never loses schedules.

**Try it without waiting:** run **Claude Accounts: Test: Simulate Weekly Alert** to show a made-up alert (bell, notification and session windows) for 15 minutes, and **Claude Accounts: Test: Auto-Start in One Minute** to watch a real auto-start run.

## A new chat for each task, with the right context

The cheapest way to work is a **new chat for each task**: a short chat re-reads little. What keeps a new chat from starting blind is a short `CLAUDE.md` in the project folder, which Claude Code reads at the start of every chat there, with any account.

Run **Claude Accounts: Write Short Project Notes (CLAUDE.md)** in a project that has none. One cheap, read-only run looks at the project and shows you a draft of at most 40 lines (what it is, layout, run and test commands, conventions, current focus, things not to do). You review it, fill in the current focus and save; it never overwrites a file. If the project already has one, the command tells you what it costs per chat (a good size is under about 1,500 tokens). Keep it to facts, and update the "Current focus" line when the focus changes.

## Hand a chat to another account

Switching accounts mid-chat is expensive: another organization's account has to re-read the whole chat (see the section below). **Hand off** carries a short summary instead.

1. In a chat tab, click the hand-off button next to the attach buttons (or run **Claude Accounts: Hand Off Chat to Another Account**).
2. Pick the account. The one whose weekly limit resets soonest, with room left, is suggested first, so limit that would expire unused gets used. Accounts that are out of limit or signed out are not offered.
3. The account that knows the chat writes a summary of up to about 600 words (goal, what is done, decisions and why, files, current state, next steps, open questions). It uses the cheapest model, works on a copy of the chat, can use no tools, and saves nothing to your chat list, so the original chat is not touched.
4. A new chat opens on the other account, in the same project folder, and starts from that summary. It costs a few thousand tokens instead of re-reading everything.

The summary is also saved in the extension's storage (one file per project, replaced by the next hand-off) so you can read or edit it. The new chat stays on the account you chose. Fine details that were not in the summary are not carried; the old chat is still there to look things up. Claude's earlier thinking cannot move to another organization's account. The model that writes the summary is `claudeAccounts.handoffModel` (default `haiku`; if it cannot take a very long chat, the chat's own model is tried).

## Connectors in every account

**Local connectors** (MCP servers you add with `claude mcp add --scope user`) are saved per account. Claude Accounts makes every account have the ones any account has: it runs Claude's own `claude mcp add-json` for each account that lacks one. It only adds. It never removes or changes a server, never overwrites one with the same name, offers each server to each account once (so one you remove on purpose stays removed), and never copies login tokens. A server that needs its own sign-in still needs it once per account.

It runs a few seconds after VS Code starts, after you switch or add an account, and with **Claude Accounts: Share Connectors Across Accounts**. Turn the automatic runs off with `claudeAccounts.shareConnectors`.

**claude.ai connectors** (Gmail, Drive, Slack and so on, set up in claude.ai) belong to each account on Anthropic's side, so no extension can share them. Connect them once per account, or use accounts in one organization, which share the connectors the organization approves.

## A different account in each window

Each VS Code window has its own account. Switching in one window moves only that window (its Claude chats and new terminals); the other windows keep the account they use, so project 1 can run on one account while project 2 runs on another, at the same time.

- A new window starts on the account you used last. A project opened again starts on the account it used before.
- A chat opened in a new window (from another project) opens there on the account you opened it with.
- The account is not written to your user settings, which every window shares. Older versions wrote `CLAUDE_CONFIG_DIR` into `claudeCode.environmentVariables` and `terminal.integrated.env.windows`; it is removed from there once. If you put `CLAUDE_CONFIG_DIR` back into `claudeCode.environmentVariables` yourself, every window takes it over and it is removed again.

## Switching accounts in the middle of a chat

Claude ties the thinking it saves in a chat to the **organization** of the account that wrote it. Each Pro account is its own organization, and a team plan is another. If an account from a different organization continues the chat, Claude shows "Claude can't use thinking from another organization": your messages, files and results all stay, but the thinking is written again and the prompt cache starts cold, so the first replies are slower and use more tokens. No extension can change that rule.

What Claude Accounts does about it, when you open a chat in its tab:

- If the chat was started in another organization than the account in use, it asks once: **Use Original Account** (the chat continues with the account that started it, so nothing is lost) or **Use This Account** (for example because the original account is out of limit). Your answer is remembered for that chat.
- Accounts in the same organization (for example two seats of one team) never trigger this.
- Set `claudeAccounts.crossOrganizationChats` to `original` to always continue with the account that started the chat, or to `current` to never ask. The default is `ask`.

## Your usage history

The extension keeps a local record of every 5-hour session (how far it went, when it started and ended), the weekly percentage over time, and which models each finished session used (replies and tokens per model, read from your chat transcripts). It is kept for three years, stays on your computer and is never sent anywhere. It is what makes the "aim" in the weekly reminder possible, and it is the base for learning how much each session should use, with which model, to finish a week.

Run **Claude Accounts: Export Usage History** to save it as JSON or CSV (one row per session) for your own analysis. Sessions are matched to chats by time, so when two accounts are used at the same moment a session can include the other account's replies. An effort column is reserved and stays empty, because Claude does not record effort yet.

## Live usage (Windows)

On Windows, usage updates within a second of every Claude reply. The extension starts Claude through a tiny relay program that passes everything through unchanged and copies only the usage line Claude sends after each reply. It makes no network calls and never reads your login.

- It sets `claudeCode.claudeProcessWrapper`, but never replaces a wrapper you set yourself.
- For chats in a terminal, it adds a status line to Claude's `settings.json`, unless you already have one.
- Turn it off with **Claude Accounts: Toggle Live Usage**. Uninstalling the extension removes both settings.

On macOS and Linux, usage updates whenever Claude saves it, or with the refresh button.

**Idle accounts.** An account you have not used for hours has a run-out login. Starting Claude for it makes Claude renew the login, and if the server refuses, Claude signs the account out. So the automatic checks skip such an account and the panel shows it as idle; press refresh or use the account to renew it. The extension reads only the expiry time from `.credentials.json` (never the tokens). On macOS the login is in the Keychain, so there automatic checks run as before.

## Troubleshooting

| Problem | What to do |
|---|---|
| "Not found" next to an account | Claude Code is not installed. Install it (the `claude` command), or set `claudeAccounts.claudePath`. |
| An account says **Sign in** | Click it and finish in the browser. The panel notices by itself. |
| Usage looks old | Press the refresh icon in the Usage header. Numbers refresh on their own every 30 seconds while the panel is open. |
| Two accounts look alike | Give them different names. Pictures show the account's initial, with more letters when initials clash. |
| A chat will not open | Its project folder may have moved or been deleted. The message says which folder is missing. |
| A chat stays loading in the Claude Code extension | Another window may have it open: Claude asks before it opens a chat in two places. Older versions also made every window reload its chats when you switched in one of them; update and reload each window once. |

## Where things are stored

Nothing moves. Your default login stays in `~/.claude` (on Windows `C:\Users\<you>\.claude`). Each extra account gets its own login folder in `~/.claude-accounts/<name>`, used as `CLAUDE_CONFIG_DIR`.

**Optional shared home** (`claudeAccounts.homeDir`): set it to a folder and every account shares one set of projects, chats, memory, skills and global rules from there, so switching accounts keeps the full context. Leave it empty (the default) to keep each account separate, exactly as Claude set it up.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `claudeAccounts.openChatsIn` | `tab` | Where chats open: `tab` (this extension's chat tab) or `claudeCode` (the Claude Code extension). |
| `claudeAccounts.accounts` | empty | Your accounts: `{ "label", "configDir" }`. Empty `configDir` is the default `~/.claude`. Usually managed from the panel. |
| `claudeAccounts.homeDir` | empty | Optional shared home (see above). |
| `claudeAccounts.liveUsage` | on | Live usage through the relay (Windows). |
| `claudeAccounts.autoRefresh` | on | Check usage by itself while the panel is open: the shown account and the one in use every `refreshSeconds`, every account every 5 minutes. |
| `claudeAccounts.refreshSeconds` | 30 | Seconds between those checks (15 to 600). |
| `claudeAccounts.handoffModel` | haiku | The model that writes a hand-off summary. |
| `claudeAccounts.shareConnectors` | on | Give every account the local connectors (MCP servers) any account has. |
| `claudeAccounts.crossOrganizationChats` | ask | What to do with a chat another organization wrote: `ask`, `original` or `current`. |
| `claudeAccounts.weeklyReminders` | on | Notify when a weekly limit is likely to go partly unused. |
| `claudeAccounts.claudePath` | `claude` | The Claude command. If `claude` isn't installed, the copy inside the Claude Code extension is used. |

## Privacy

The extension reads Claude's local files (chat list, usage numbers) and runs Claude's own `claude auth status` to show who is signed in. It never reads or copies your login token and sends nothing anywhere. If Claude is slow to answer, the panel falls back to the account details Claude keeps in `.claude.json` and only checks that a credentials file exists, without opening it.

## Enjoying it?

A rating on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=abhi-0404.claude-accounts&ssr=false#review-details) helps other developers find Claude Accounts, and a star on [GitHub](https://github.com/abhi-0404/claude-accounts) is just as welcome. The extension asks at most twice, only after it has helped for a while, and never again if you say so (or run **Claude Accounts: Rate Claude Accounts** any time).

## Develop

```bash
node --test test/
pnpm dlx @vscode/vsce@3.6.0 package --no-dependencies
```

The screenshots and animations are generated from fictional demo data: `cd scripts/capture && pnpm install && node capture.js all`, then `python make_gif.py out/<name> ../../docs/media/<name>.gif <width>`. They need Microsoft Edge and Python with Pillow.

The relay is `relay/ClaudeRelay.cs`, built with the .NET Framework compiler that ships with Windows:

```bash
C:/Windows/Microsoft.NET/Framework64/v4.0.30319/csc.exe /nologo /optimize+ /target:exe /r:System.Web.Extensions.dll /out:bin/claude-relay.exe relay/ClaudeRelay.cs
```
