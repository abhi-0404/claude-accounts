# Handoff

## 2026-12-24: 0.27.2, auto-start queued again and again

- Seen on Kaya, 23 Dec 20:45 to 22:06: the user had started a session, the agent had only old usage and queued "start now" on every run, and an editor dropped it each time without telling the agent.
- agent.js runOnce: before queueing a "start now" from usage older than 10 minutes, checkLive is asked, only for accounts roll() would queue.
- extension.js tellAgent + autostart.sharePlan: an editor that skips an entry saves its usage to agentPlans, so it also works for logins the agent may not ask. Tests: test/agent.test.js.

## 2026-12-24: 0.27.1, projects of one account in one browser

- Cause, reproduced in the real Chrome: Claude's extension ties the "Claude (MCP)" group to its first tab. When that tab closes, the group is dissolved and every chat gets "Tab N is not in Claude's tab group".
- chrome-link.js serve(): ownTab (makes a tab, and the group when missing), holdsGroup (the first tab is not closed while others are open), reopen (a lost tab this chat made comes back at its last address; the step is not repeated), navigate without a tabId gets its own tab. Owners in chrome-tabs.json carry the project folder name.
- A tab of a dissolved group stays in Chrome outside the group; no tool can close it, the user does.
- Claude's extension has separate groups per session, but only for hosts such as the desktop app; `claude --claude-in-chrome-mcp` never sets it, so all chats share one group.
- test/fixtures/fake-bridge.js: FAKE_GROUP behaves like the real group. Tests: test/chrome-link.test.js.

## 2026-12-23: 0.27.0, many chats in one browser, tabs in the same window

- chrome-link.js: the lock per browser is gone. Tabs are claimed per chat in `<data>/chrome-tabs.json` (claim, unclaim, tabUsers; 10 minutes, or until the chat's process ends). Tests: test/chrome-link.test.js. Making the tab group takes a short turn per browser (groupTurn, 10 s at most), so two chats never make two groups.
- Running chats keep the old server, and its lock among themselves, until they are started again. No reload is forced.
- chrome-same-window/: a small Chrome helper (Manifest V3, only tabGroups and storage). Claude's extension always makes its "Claude (MCP)" group with chrome.windows.create and has no setting for it; the helper moves a new group into the window used last. The toolbar button moves an existing group into the current window. It is in the .vsix, copied to `<data>/chrome-same-window` at start (chrome-helper.js).
- Add the helper once per Chrome profile: the button in the Browsers view (browsers.js sameWindow) opens guide.html in that profile (Chrome refuses chrome:// pages from other programs); then Developer mode on, Load unpacked, paste the folder. Chrome does not need a restart.
- Checked in a headless Chromium: the group keeps its id, later tabs open in the same window, a group the user placed stays, other groups are not touched. Also checked there with a copy of Claude's real extension (1.0.121): one window with the helper, two without. Left: add it in the real Chrome and look. Reviewed; the findings are fixed.
- All 9 accounts linked to the Abhishek browser used the real Chrome together through the installed copy: 9 own tabs, about 2.5 s per page, 12 s in all. Krishna, Sam and Shikha are not linked.
- Installed in VS Code and Kiro, and copied to `<data>/bin/chrome-link.js`, so new chats use it without a reload. Merged to main via PR.
- Page scripts and screenshots timed out in the real Chrome while the PC was at 100% CPU with 0.7 GB free, also with one chat on the old version.

## 2026-12-22: 0.26.0, time left on the Session meter

- media/panel.js: meter() shows the left-pill for session too. leftText(iso, fine) gives "3h 20m left" / "10 min left" for the session (data-fine="1" so tick() keeps the fine form); the week is unchanged.
- media/panel.css: an empty pill (after the reset) is hidden.
- Test: test/attribution.test.js "time left: the session pill ...".
- Installed in VS Code and Kiro. Merged to main via PR.

## 2026-12-22: 0.25.0, a better refresh

- New `refresh.js` (pure): `friendlyReason(message)` ({code, text, short, raw}: signin, nonumbers, timeout, start, rate, unknown), `order(accounts, {selected, active, info, now})` (shown account, then the one in use, then oldest `max(fetchedAt, last good checkedAt)`; accounts checked OK in the last 15 s go to `skipped` and count as done), `summaryText`, `progressText`, and `Run` (queue, current, ok, failed, skipped, `takeOver`, `stop`, `snapshot`). Tests: `test/refresh.test.js` (logic, panel rendering through the real `media/panel.js` source, css), plus an extension-level test in `test/window-account.test.js` ("a manual refresh of every account...").
- `extension.js`: `refreshRun` (a `refresh.Run`) replaces `refreshingAll`; `work`/`startWorkers`/`endRun`; `refreshAllUsage(keys?)` (a click during an automatic run calls `takeOver` and starts a second worker; `keys` is Retry failed); `stopRefreshing()` (message `stopRefresh`). `checkUsage` now returns `{ ran, error }` and sets `liveInfo.result = { at, changed: ['session','weekly'], manual }`. State has `refreshRun` (a snapshot, only for manual runs: total, done, failed [{key,text,short,raw}], queue, current, doneAt, finishedAt, stopped, summary {text, retry}) instead of `refreshingAll`; the server drops it 8.3 s after a manual run ends. `state.js` adds `live.reason` (friendlyReason of `live.error`).
- `media/panel.js`: `refreshedAll()` (age, or "3/10" while running), `refreshAllButton()` (click while running = stop), `rowMark()` (queued, checking, done, failed), `refreshSummary()` (line under the first group head, `Retry failed` sends `refreshAll` with `keys`), `failNote()`, "up to date" via `data-hold` on the age span, meter `flash`, `#limits.checking` for the pulse. `tick()` fades done marks (3 s), hides the summary (8 s) and ends the "up to date" label (2.5 s) without a redraw. `media/panel.css` end: row marks, summary, pulse and flash, each with a `prefers-reduced-motion` rule; colors only text, accent and error (a quality test enforces it).
- Sign-out fix (same version): root cause is a Claude start renewing a login with under 5 min of access token left (single-use refresh token; a renewal cut off by our timeout, a sleep or a network drop leaves the next one refused and the login emptied). `lib.js` `loginState` adds `endsAt`/`ended`; `beat`, `renewalBlock`, `loginEndsSoon`, `probeOnline`. `extension.js`: `readSignIn` reads the files for such logins, `checkUsage` (now a wrapper over `checkUsageNow`, one in flight per account) blocks every manual and automatic path with `lib.autoCheckBlock` and returns `{ran, error, why}`; only `renewLogin()` (message `renewLogin`, after `renewalBlock`) passes `{renew: true}`, which uses `live.js` `PATIENT_MS` (4 min start/answer, 4 min before Claude would be killed). Runs record such accounts as `notAsked` (`Run.skip`), shown as an idle mark and "N idle not asked". MCP check, connector sharing, auto-start and `agent.js` skip or wait the same way; `warnEndingLogins` warns 5 days before a login's fixed end. Tests: `login-state`, `agent`, `window-account` ("never starts Claude...", "Renew login...").
- Sign-out review fixes (same version): `chrome-link.js` `ownerIdle(dir)` (inline copy of the autoCheckBlock rule, 10 min margin, bin/ has no lib.js) makes `openBridge(dir, onExit, who)` return a failing bridge instead of starting one; bridges spawn `detached` (libuv kills non-detached children when Node exits, checked on this PC), `close()` ends stdin only once no answer is awaited (60 s before a kill), and serve mode waits up to 30 s for answers before exiting. Chrome's tool list is kept in `<data>/chrome-tools.json` (refreshed by the first bridge opened for a call). `browsers.js` skips idle owners (`rows(..., idle)`). `lib.js`: `BACKGROUND_MARGIN_MS` (10 min) and a margin argument to `autoCheckBlock`; `readStatus` checks again inside `limited()` and answers `{blocked}` from the files; `runClaude` (patient: detached, never killed, answers after `PATIENT_MS`, `proc.exited` for `hold`); `endGently` (stdin end, kill after 15 s); `loginEnded`; `proxyFor` and a CONNECT probe in `probeOnline`; `RUNNER_WAKE_GAP_MS` 7 min. `once.exclusive` `hold(p, limitMs)`. `extension.js`: `claudeFor` re-checks with `opts.margin` and runs patiently for an expired login; `checkUsageNow` re-checks inside the job (`not checked:` errors are not shared); auto-start uses `runClaude` and `hold`, confirm checks are automatic; `seedWake()` from `<data>/agent-beat` or uptime, and activation counts as a wake for auto-start; `renewAfter` queues a Renew pressed during a check; `warnEndingLogins` says once when a login has ended. `agent.js`: patient sends (gate also inside the job), beat at start and end, `d.sleep` overshoot sets `wokeAt`, `main` waits for patient runs (until 9 min). `browser-mcp.js`: `loginGate` before a run, cancel or time limit answers at once and kills after 15 s (the profile stays locked until then). `phone.js`, `chat.js` `kill()` use `endGently`. Fixture `once-window.js` writes by rename. Tests added in chrome-link, browsers, login-state, agent, browser-mcp, window-account. Second review: `runClaude` stops a patient run after `PATIENT_CEILING_MS` (25 min) and keeps its pid in `<data>/patient/<id>.json` (`patientFile`, `patientRunning`); the editor auto-start, `claudeFor` and the agent (`d.patientBusy`) skip with a transient retry while it lives; `MANUAL_MARGIN_MS` (7 min) for clicks; `claudeFor` checks `renewalBlock` before a patient run (manual connector sharing); `ownerIdle` returns 'soon' for a token not run out yet and `idleText(who, why, self)` words each case (self: the chat's own account); `readTools` keeps only entries with a name; `browsers.js` keeps the reason per owner (`notAsked`); `chat.js`/`phone.js` `kill()` ends gently only near a renewal and returns a promise then, Stop stays busy until it resolves, and `ensureProcess` refuses while `this.ending`.
- Review fixes: Stop sets `noAutoRunBefore` (5 min) and an automatic run does not replace a manual run on show; keyed runs are `partial` (no `refreshedAllAt`); a takeover counts only what the manual run asks (`takeOver` clears the automatic run's results); `friendlyReason` token regex anchored to auth words; the meter flash runs once per answer (`flashed` map); one `#refresh-live` aria-live node, Retry buttons name the account, a square in the Stop button, a 500 ms guard against a double click becoming Stop; `endRun` returns early when disposed.
- Preview (constructed mid-run and summary states, real panel code, no emails): `scratchpad/refresh-all-progress.png`, `refresh-all-summary.png`, `refresh-single-failed.png` (scripts in `scratchpad/preview-refresh/`).
- Left: not seen in a live VS Code window; `Renew login` needs trying on a real idle login; still open sign-out risks: a chat ending in the middle of a browser call (Claude ends a bridge 30-60 ms after its input closes), Claude Code or Task Scheduler killing a process tree, `/chrome` link (`claude mcp add-json`, user action) and a browser task stopped on server exit; running `chrome-link.js serve` processes keep the old code until their chat restarts (bin/ is updated on activation); `window-account` "a manual refresh of every account..." can flake (a check that fails in under 40 ms is never posted as current); `window-account.test.js` "two editors share one history file..." still fails (older, time-dependent). Not packaged, installed or committed.

## 2026-12-22: 0.24.0, who used it in the History chart

- `attribution.chartSplit(acc, slots, activity, now, coverFrom)` (pure): per 5-hour session `[start, mine, others]` (the window's own samples through `split()`, latest = the slot's peak) and `rises` (times the weekly number rose with no local activity between the previous sample's last sighting and the rise). Only from `coverFrom` (now minus `RETAIN_MS`, 14 days); older sessions and weeks are not split. Returns null when others used nothing in that range. Sent per account as `weekly.attrib` (`rises` = judged others, `mine` = judged this PC, the rest not judged; about 1.5 KB). The weekly state is seeded from a week before the covered range without judging it, so a late lower report is no phantom rise. Activity times are floored to the minute and de-duplicated (a reply that follows a reading within the same minute can be missed; accepted); the cache file is version 3. Bars before the activity data stay grey with a tooltip saying so; "me" keeps the accent colour at partial opacity, others full cyan.
- `extension.js`: `weeklyInfo()` adds `attrib` via `chartAttribution()`; `usageSplits()` and the chart return nothing until `activityReady` (first scan done), because with no activity data every reply would look like someone else's. Scan retention 14 days; cache file `<data>/activity-cache.json` is now version 3 (older ones are ignored).
- `media/panel.js` `historyView`: `barSplit()` (stacked `.sbar.split` with `i.me` and `i.ot`), `otherRuns()` and `curveRunPath()` (cyan overlay path `.oth` over the weekly line), legend and tooltips; shown only when the range has others (`showSplit`). `--others` is cyan in `panel.css` (`--vscode-terminal-ansiBrightCyan`, light themes `ansiCyan`) and `phone.css`.
- Preview of the real data (Naitik, read-only): scratch scripts outside the repo built the panel state from the real files and screenshotted the real panel code with Edge (see scripts/capture for the same approach).
- After user feedback: no dots on the line and no dark outline; the others parts are the same 2px smooth curve, only cyan.
- Reviewed by an Opus agent (no blockers, all findings fixed). Tests: 409 run, 407 pass, 1 skipped, 1 fail: `window-account.test.js` "two editors share one history file..." ("the moved account shows its earlier week", 1 !== 2). It fails the same on the committed 0.22.0, so it is older and time-dependent, not from this work. Left: fix that test.
- Packaged and installed 0.24.0 in VS Code and Kiro. Not committed.

## 2026-12-22: 0.23.0, meters split into "you" and "others"

- New `attribution.js` (pure plus one disk scanner): Anthropic gives no per-device usage, so every rise between consecutive history samples of the current window (chain starts at 0% on the window start, `resetsAt` minus 5 h or 7 days) is "mine" when this PC had Claude Code activity for the account within (the previous number's last sighting, this sample + 2 min], else "others". `history.record` keeps `seen` on a sample: the last time the same numbers were confirmed (history stores a sample only when a value changes), so the reply behind a reading never claims the next rise. Drops are ignored; parts are scaled to add up to the percent shown. `accountSplit(acc, plan, activity, now)` returns `{ session, weekly }` (each `{ mine, others }` or null; null when others < 1 point).
- Activity: `ActivityScanner.scan(projectsDir)` reads `projects/*/*.jsonl` modified in the last 7 days; a reply (`"type":"assistant"` line) belongs to the account of the latest `session-owner` line before it. Helper agents (`<proj>/<chat>/subagents/*.jsonl`, no owner lines, more than half of all replies here) take the owner of their chat file. Cached per file by size and mtime, only appended lines are read (1 MB chunks, partial last line waits); the cache is saved to `<data>/activity-cache.json` (at most once a minute) and loaded by every new window. A forced pass (2.5 s debounce) runs when usage numbers change or a chat file grows, so a fresh local reply is not shown as "others"; the same account id in several history folders is merged. Auto-start messages use `--no-session-persistence` (no transcript), so a send that went through is logged in shared state `autoStartSends` (`autostart.addSend`, written by the editor and agent.js) and counted as this PC.
- `extension.js`: `usageSplits()` (called by `currentStateBase` and `phoneAccounts`), `refreshActivity()` (3 s after start, then every tick, at most every 90 s, one scanner per shared history folder). `state.js` adds `split` per account; `phone.js` `publicAccounts` adds `sessionSplit` and `weeklySplit` (whole numbers).
- UI: `splitView()` and `meter()` in `media/panel.js` (two `<i>` segments, `.split-tag`, tooltip lines, aria-label with the split), colors `--others` (`--vscode-charts-purple`) in `media/panel.css`; same idea in `media/phone.js` and `phone.css`. With no split the markup is unchanged.
- Limits: sparse samples give a coarse split (a long gap with any local activity is all "mine"); others includes your own web and phone app use; the first rise of a window is judged from one interval only. Tests: `test/attribution.test.js`.
- Not packaged, installed or committed.

## 2026-12-22: 0.22.0, MCP Servers view

- New `mcp-status.js` and view `claudeAccounts.mcp` ("MCP Servers", next to Browsers): runs `claude mcp list` for each signed-in account (2 at a time, 90 s, cwd = home) only on "Check MCP servers" or refresh, never at startup. Rows group a server across accounts ("github plugin, connected in 9 of 10 accounts"), problems first; children show each account's status and detail; failed checks go under "Could not check".
- The last result is saved (redacted) to `<data>/mcp-status.json`; another window shows it for 10 min instead of checking again. `redact()` hides URL credentials, secret query values and flags, and token shapes (github_pat_, ghp_, hf_, sk-, glpat-, xox, AKIA).
- `claudeFor(account, args, opts)` takes optional `cwd`, `timeout`, `lenient`; existing callers unchanged.
- Shared MCP setup on this PC (outside the repo): plugin `shared-mcp@abhi-local` in `D:\Claude\.claude-home\local-marketplace` (hf via `HF_TOKEN`, exa via optional `EXA_API_KEY`), plus `github@claude-plugins-official` (`GITHUB_PERSONAL_ACCESS_TOKEN`) and `huggingface-skills`, all enabled in the shared settings.json.
- Reviewed by an Opus agent: 8 findings, 7 fixed (left: a killed check may leave stdio MCP server processes running). Tests: `node --test --test-timeout=60000 "test/*.test.js"`: 371 run, 370 pass, 1 skipped. Plain `node --test test/` fails on Node 22 ("Cannot find module test").
- Packaged and installed 0.22.0 in VS Code and Kiro. Not committed. Left: open the view in a real window and click Check.

## 2026-12-22: 0.21.0, auto-start with no editor open

- New `agent.js` (plain Node): one pass per account: reads `state.json` (accounts and `autoStartAll` from `settings`, `{claudePath, enabled}` from `agent`), rolls the queue with `autostart.roll`, sends due tiny messages under `once.exclusive` with the same claim locks and `autoStartTried` as the editor, so the editor and the agent never both send. Keeps its live usage in `agentPlans` and confirms the real `resets_at` 20 s after a send. Waits in-process when the next start is under 5 min away. Run budget 8 min, single-instance lock `locks/agent.lock`, log `<data>/agent.log`. `node agent.js --data <data> --dry-run --no-fetch` prints a per-account summary and changes nothing.
- New `bgtask.js`: copies the runtime files to `<data>/agent/`, registers the hidden task "Claude Accounts Auto-start" (current user, no admin): at logon and every 5 min, StartWhenAvailable, via `conhost.exe --headless node agent.js`. Retries without the logon trigger on access denied. Node path: Program Files first, temporary paths (fnm) rejected.
- `extension.js` `syncAgent` (8 s after activation and on setting changes, async): writes `agent` and installs or removes the task. Setting `claudeAccounts.autoStartInBackground` (default on). One-time message with "Turn Off". Skipped in tests (`CLAUDE_ACCOUNTS_NO_TASK=1` or extension test mode). `uninstall.js` removes the task and the agent copies.
- `autostart.js`: passing failures (spawn, network, timeout) retry after 10 min (`RETRY_TRANSIENT_MS`), Claude's own errors still 3 h; a pending mark before sending; `skipReason` no longer blocks the real reset when fresher usage shows no session.
- Reviewed by an Opus agent: 16 findings, 15 fixed. Left: finding 1, the default login (`configDir` '') has key '' and `roll` skips it, in the editor too (none of the 10 accounts here uses it).
- Verified: 120 tests pass (agent, bgtask, autostart, autostart-flow, quality, fresh-user, format); dry run on the real data shows every account's next window at its real end; a throwaway task with the generated XML was created without admin, ran Node hidden with paths containing spaces and `&`, and was deleted.
- Packaged and installed 0.21.0 in VS Code and Kiro. The real task is created when an editor window reloads. Check: `schtasks /Query /TN "Claude Accounts Auto-start"` and `<data>/agent.log`. Not committed.
- Also in 0.21.0: a reset under an hour shows minutes (`minsUntil` in media/panel.js; phone.js; lib.js `fmtReset`).

## 2026-12-21: 0.20.0, auto-start every account, and runs missed while asleep

- Bug: Ara DS auto-start due 16:50 on 21 Dec fell while the PC slept (15:54-18:17). On wake it was 87 min late; anything over 10 min (GRACE_MS) was dropped as missed, so no session started. Sends while awake worked (log: "auto-start sent" every 5 h).
- Catch-up: `autostart.due` now covers up to `CATCH_UP_MS` (5 h) late; `pickDue` sends the latest per account; `reflow` moves the account's later entries to follow the new window after every send (Claude starts a window on the 10-minute mark at or before the message, so reflow uses the answer time). A late send refreshes usage first (`checkUsage(account, true)`).
- Every account (`claudeAccounts.autoStartAll`, default on): `rollAutoStarts` (tick, start-up, every panel draw) keeps one entry per signed-in account: now when no window runs, else at its end (`windowEnd`: Claude's reported `resetsAt`, else 5 h after our last message). Shared `autoStartTried` {key: {at, ok}} is written before sending and after; `skipReason` refuses a second message within a window of our own; a failure waits 3 h; a used-up week and empty/half-written logins are skipped; an unticked window blocks its 5 hours. `answerError` reads `is_error` in the CLI JSON.
- Expired access tokens are NOT skipped (the message renews them, as a chat does). This is the path that signed Riya and Abhishek out on 2-3 Dec when a renewal was refused. Watch the log for "lost its login" after a scheduled auto-start.
- Reviewed twice by an Opus agent: 6 + 7 findings, all fixed except "reflow lost if the window closes mid-send" (roll refills). Fixes of the second review not reviewed again. Tests: `node --test test/*.test.js`: 291 run, 290 pass, 1 skipped.
- Packaged and installed 0.20.0 in VS Code and Kiro. Not committed.

## 2026-12-15: 0.19.0, phone access

- New `phone.js` (pure Node): `PhoneServer` serves `media/phone.html|js|css` and a JSON API; `PhoneChat` runs one Claude CLI per chat in stream-json mode (same protocol as `chat.js`), keeps events in memory, and the page long-polls `/api/events`. Listens only on 127.0.0.1 and Tailscale IPv4 (100.64.0.0/10), port `claudeAccounts.phone.port` (8787); the port is the one-window lock, other windows retry each minute (`syncPhone` in the tick).
- Auth: 6-digit pairing code (hash only, 10 min, 5 tries) in `<data>/phone.json`, exchanged once for a 32-byte key sent as `X-Key`. Host header check against DNS rebinding. `Unpair All Phones` clears the key. Page never sees login folders.
- Per-project account in `phone.json` `projects`; default is `handoff.rank` (most weekly left). Switching a chat restarts Claude on the new account with `--resume`; without a shared home the transcript is copied into that account's projects folder first.
- Tests: `test/phone.test.js` (11, incl. a fake-Claude end-to-end). Full suite: 280/282 on one run; the failures alternate between two timing tests in `window-account.test.js` that pass alone, with and without this change.
- Checked in the browser pane at phone size against a fake server: pair, projects, chat, permission prompt, markdown, account switch, reload stays paired.
- Installed in VS Code and Kiro; not committed. Left: Tailscale on laptop and phone, then a real pairing.

## 2026-12-04: 0.18.8, idle accounts no longer signed out by the automatic usage check

- Bug: Riya (3 Dec 13:18:09) and Abhishek personal (2 Dec 11:21:23) were signed out right after the PC woke. The automatic usage check started Claude for an account idle for hours; its 8-hour access token had run out, Claude tried to renew it, the server refused, and Claude wrote `.credentials.json` back with empty tokens 0.3-0.6 s after starting.
- Fix: `lib.loginState(dir)` reads only `expiresAt` and whether both tokens are present (never the tokens). `lib.autoCheckBlock` says 'expired' (within 5 minutes of expiry), 'empty', 'busy' (file mid-write) or ''. `checkUsage(account, true)` skips Claude for those and sets `live.idle`; the panel shows "Idle" or "Sign in again". The reset-confirm timer now counts as automatic. Manual refresh and Refresh Everything still check (and renew).
- `noteSignOut` logs a warning when a login loses its tokens during a usage check or a scheduled auto-start (expiry, start time, whether this window started Claude) and re-reads the sign-in. `statusFromFiles` treats an emptied login as signed out.
- Not covered: macOS (Keychain, no file), and chats you open yourself still renew without our lock.
- Reviewed by two Opus agent passes; first pass: 2 must-fix + 6 smaller, all fixed except auto-start blocking (kept: you opted in; it now logs). Tests: `node --test test/*.test.js`: 271 run, 270 pass, 1 skipped.
- User step: sign Riya and Abhishek personal back in from the panel. Reload VS Code and Kiro windows to load 0.18.8.

## 2026-12-01: 0.18.7, every chat in a window on the window's account

- Bug: the Kiroween 2006 window was switched to Ara MG at 22:29:53, but its empty "Claude Code" tab had started claude.exe at 22:29:38 on Abhishek. The old mover skipped tabs with no saved chat ("left Claude tab as it is"), so that chat kept spending Abhishek.
- Fix: `moveOpenChatsToActiveAccount` reads `<login folder>/sessions/<pid>.json` (`lib.liveSessions`) to see which account each running Claude really uses. It counts only processes this window started (extension host -> claude-relay.exe -> claude.exe, `lib.processParents` + `lib.startedBy`), waits until the chat's `status` is `idle`, and reopens by id when a transcript exists (`lib.chatFile`), or as a new chat. `lib.planChatMoves` never guesses: new-chat tabs get leftover chats only when the counts match exactly. Otherwise the user gets a warning.
- "In use" is now a button: clicking it applies the account again and runs the mover. A window also runs the mover once, 10 s after it opens.
- Reviewed by a second agent: 6 findings, all fixed and tested; the fixes were not reviewed again. Tests: `node --test test/*.test.js`: 257 pass, 1 skipped. (`node --test test/` treats the folder as one file in this Node version and fails.)
- Packaged `claude-accounts-0.18.7.vsix`, installed in VS Code and Kiro. Left: reload every window, check it in the live panel, commit.

## 2026-12-01: 0.18.6, accounts signed out after sleep

- Pritam and Naitik lost their logins at 08:32 (wake from sleep): `.credentials.json` was left with empty tokens. Every window ran `claude auth status` for every account at once, and that command renews an expired login; a refused renewal empties the file (reproduced with a fake login). The real refusal itself was not logged.
- `once.js`: one Claude per account at a time (lock in `~/.claude-accounts/locks`), answers shared in `<data>/checks`. Used by the status check, usage check, connectors, auto-start and sign-out. `broker.js` no longer takes a running holder's lock just because the PC slept. `live.js` gives Claude 15 s to close. Open chats and chrome-link take no lock.
- Reviewed by a second agent: 4 must-fix findings, all fixed and tested; the fixes were not reviewed again. Run the tests: `node --test "test/*.test.js"`.
- Left: a window running 0.18.4 still checks the old way until it is reloaded. Naitik and Pritam need a sign-in.

## 2026-11-30: 0.18.5, age next to the refresh-all button

- `refreshedAllAt` (per window, in memory) is set when a refresh of all accounts ends; the Accounts header shows its age, the tip lists each account.
- `autoRefreshAll()`: every 5 minutes, one account at a time, panel visible and window focused; stops when the window loses focus. Not seen in the live panel yet.

## 2026-11-30: 0.18.4, slot lengths and a test leak

- Bell card: each box is (end - start) / 5h long (`slotSizes` in media/panel.js), one scale for all rows; boxes under 4px are drawn 4px.
- A test run at 16:11 left `~/.claude/agents` and `commands` pointing to a Temp folder (work left over after a test). Links repointed to the shared home; `linkAllAccounts` and `installChromeCommand` stop once the window is closed, and the two tests that activate the extension keep a sandbox home for the whole process.
- The shared `agents` folder has been empty since 13 Nov (moved to `disabled-2026-11-13`); left alone.

## 2026-11-30: 0.18.3, refresh-all button

- Refresh button before the sort arrows in the Accounts header (`refreshAll` message, `refreshAllUsage()`); it spins until every signed-in account is checked. Installed in VS Code and Kiro; not seen in the live panel yet.

## 2026-11-30: 0.18.2, /chrome faster

- A link asks only the account that has the browser (last seen list in chrome-browsers.json): about 2.0-2.7 s instead of 6.7 s; list of all 8 accounts 4.8 s instead of 7 s; connect and open a site 4.3 s with no model call. Not reviewed by a second agent.
- The "Claude (MCP)" tab group in Chrome is made by the Claude extension for every session.

## 2026-11-30: 0.18.1, /chrome with a task

- First line is the command, later lines are a task for the chat. Real link made by the user: Abhishek to Kaya (server added to the Abhishek account); Gmail opened in that browser through the link (mail not read). Not tried yet: the tools from a chat in the VS Code panel after a reload.

## 2026-11-30: 0.18.0, /chrome, Browsers view, same in VS Code and Kiro

- **/chrome** (`chrome-link.js`, file written to the shared home's commands): links accounts to browsers, many to many; `browsers.js` is the Browsers view. The server and command run from `claude-accounts-data/bin`. Live test: chats on Abhishek and Naitik each read example.com in both browsers (Kaya's and Abhishek's), about $0.002 each. First link for an account adds the MCP server `browsers` to it: reload the window once.
- **Header:** with a second view (Browsers) VS Code shows the project name as the view's own header; the line above still says CLAUDE ACCOUNTS.
- **Same in both editors:** `sync.js` (account list and settings, three-way per editor, record in state.json `settings`). Backups of both settings.json in claude-accounts-history-backup-2026-11-30.
- **Kiro had no commands** because its window fell back to the default login (window account was only stored on Switch). Fixed; the default login also gets links to the shared commands and agents.
- **Lost chat:** Kiro chat 956c6814 (D:\work\kaya-ai) was never saved: `~/.claude/projects/d--work-kaya-ai` was a junction to the old D:\.claude-home. 18 dead junctions repaired (list in dead-project-links.json); `repairLink` now does it.
- **Sam's usage:** a session that ended with no window open was recorded as 0%; fixed (`offerPlan`, `applyResets`). Numbers still on disk were joined into the history (Sam 21 Nov 99%, 29 Nov 16%).
- Refresh Everything checks every signed-in account. Chat icon opens a new Claude Code chat.
- Tests: `node --test "test/*.test.js"`: 229 run, 228 pass, 1 skipped. Three Opus reviews (11, 6 and 6 findings), all fixed; the last fixes were not reviewed again. Not tested by hand in the live panel yet.

## 2026-11-30: connect an account to another account's browser by command

- `node scripts/connect-browser.js --as Abhishek --browser Kaya [--test]` (temporary MCP config, nothing saved). Tested with --test: Abhishek -> Kaya, Kaya -> Abhishek and Naitik -> Kaya connect; control Naitik -> Naitik does not. About $0.0015 each. Not tested: the interactive chat, a real page, selecting by browser name.
- Header prefix: checked in VS Code and Kiro's workbench code: one view is always shown as "container title: view title" unless both are equal, and the container title is fixed in package.json. Waiting for the user's choice.

## 2026-11-30: 0.17.2, a switch moves every open chat

- Cause: after a switch, open Claude tabs are closed and reopened on the new account, found by title. The tab shows the latest message (`last-prompt`), which was never read, so a continued chat was skipped and kept running on the old account. Also, chats of 256 KB-1 MB were never read past 256 KB.
- Fix: `readSessionMeta` returns `titles` (custom, AI, latest message, first message) and reads the end of every chat; `lib.matchTabs` matches tabs to chats (no chat twice, this project first, newest unused chat of this project as a fallback, new empty tabs left alone). Tests: test/tabs.test.js.
- Browser brainstorm: only the user's own browsers count. Chrome profiles Default and Profile 11 (both "Abhishek") have the extension, paired with Kaya and Abhishek; Profile 13 is a friend's and is left out.

## 2026-11-30: 0.17.1, project name in the view header

- The project line inside the panel (folder icon, "No folder open") is gone. `updateViewTitle()` sets the view title to the first folder's name, so the header reads "Claude Accounts: Kaya AI" ("+N" for more folders, "Accounts" with no folder). VS Code always shows the container name first.
- Installed in VS Code and Kiro. Tests: 197 run, 196 pass, 1 skipped.

## 2026-11-30: 0.17.0, one local data folder for VS Code and Kiro

- **Why weeks were missing:** (1) VS Code and Kiro each kept a usage-history.json in their own globalStorage;
  (2) every window overwrote the whole file with its own copy; (3) history is keyed by login folder, so
  moving the folders to D: orphaned the older weeks; (4) an unreadable file became an empty one.
- **Now:** `shared.js` (lock, merge on save, atomic rename, daily .bak, damaged files set aside). Data in
  `D:\Claude\.claude-home\claude-accounts-data`: usage-history.json, state.json (autoStarts,
  autoStartsDeclined, reminders), locks. Each editor's older file is read and joined at every start, never changed.
- `history.mergeStores` (union, idempotent) and `history.fold` (joins old login folders by account id + org,
  stored in `ids`; the file keeps the original entries).
- Auto-start message: lean flags, measured 31,070 -> 632 tokens ($0.0033 -> $0.0001), Haiku.
- Account per window (0.16.0) needs every open window reloaded: 0.15.0 windows still write the account to
  user-wide settings, which moves all windows.
- "Browser connected" is the Claude Code extension's own banner (`claudeInChromeDefaultEnabled` is true for
  Abhishek, Kaya and Pritam), not this extension.
- Review (Opus): 9 findings, all fixed. Tests: `node --test "test/*.test.js"`: 197 run, 196 pass, 1 skipped.
- Packaged and installed in VS Code and Kiro; reload every open window of both. Left: look at it in the live panel, commit when happy.
- Backups of both old files: `D:\Claude\claude-accounts-history-backup-2026-11-30`.

## 2026-11-30: release 0.16.0 (installed, not committed)

- Version 0.16.0: the unreleased work below (auto-start on alert, an account per window, browser broker files) plus a new **project header** above the accounts (folder name of this window, full path on hover; `renderProject()` in media/panel.js, `.project` in panel.css).
- Tests: `node --test "test/*.test.js"`: 185 pass, 1 skipped. Packaged `claude-accounts-0.16.0.vsix`, installed with `--force` in VS Code and Kiro (default profile and the "Claude Abhishek" test profile).
- Left: reload open windows to load it; check the header and the auto-ticked slots on an alerted account; commit when happy.

## 2026-11-29: browser_task (step 2) and auto-start on alert

**Browser broker, step 2 (built, tested, not wired into the extension yet)**
- `broker.js`: lock + first-in-first-out queue per resource, plain files in `~/.claude-accounts/locks/<name>/`.
  Holder and waiters touch their file every 5 s; a dead pid or 60 s without a touch is taken back.
- `browser-mcp.js`: stdio MCP server. `browser_task(task, profile?, model?, max_turns?, timeout_minutes?)`
  waits for the profile lock, runs `claude -p --chrome` (prompt on stdin) with that profile's
  CLAUDE_CONFIG_DIR, only Chrome tools allowed, and returns status + a 1,500-character answer marked as page
  data. Status: ok / blocked / error / timeout / cancelled / busy. `browser_status` lists holders and queues.
- Run: `node browser-mcp.js --profile "personal=D:/Claude/.claude-personal/abhishek|Abhishek" --profile "work=D:/Claude/.claude-kaya|Kaya" --default personal`
- End-to-end check (29 Nov): a Naitik `claude -p` called browser_task; the run went to Abhishek's login
  ($0.011 there, $0.009 on Naitik). Chrome itself was closed, so the answer was "not connected"; the
  loop, lock and accounting all worked. Rerun with Chrome open to see a real page.
- Left: register it for every account (copy to global storage like the relay, then `mcp add-json`),
  step 3 (fallback to Kaya when Abhishek is near its limit), step 4 (Browsers card, status bar, Test button),
  and the direct mode (borrowed `--claude-in-chrome-mcp`, needs the lock around a proxy).

**Review fixes (Opus reviewer, 4 bugs, all fixed with tests):** spawn failure no longer crashes (and
`claude.cmd` runs through cmd.exe); a stale lock is taken back by rename-and-check, so a live lock is never
deleted, and `status()` is read-only; a lock stays held while its process or its browsing run (`childPid`)
lives, even after sleep; the server kills its runs on exit or signal.

**Auto-start on alert**
- `autostart.fill()` ticks every alert window that has none within half a window and that you did not
  untick (marked `auto`); while a session runs, auto entries move to its real windows; `decline()` remembers unticks (globalState `autoStartsDeclined`). Runs in `currentState()`.
  The 8 auto-start limit is gone. Setting: `claudeAccounts.autoStartOnAlert` (default on). Test alerts
  (Simulate Weekly Alert) are not auto-filled, so they never schedule real messages.
- Note: `npm test` (`node --test test/`) fails on Node 22 (it treats the folder as one file). Use
  `node --test "test/*.test.js"`: 186 tests, 185 pass, 1 skipped.

## 2026-11-25: browser experiment (for the planned "browser broker")

**Question:** can one account use Claude in Chrome through another account's extension?

**Result** (each test: one `claude -p` with Haiku, one `tabs_context_mcp` call, total about $0.06):
- Abhishek and Kaya connect with `--chrome` (each has its own extension). Naitik does not: "logged into
  claude.ai with the same account as Claude Code". So pairing needs the same account.
- **Borrowing works:** a Naitik run given an MCP server `claude --claude-in-chrome-mcp` with
  `CLAUDE_CONFIG_DIR` = Abhishek got all 20 Chrome tools and the extension answered. Control: the same
  server under Naitik's own login says "not connected". Only the bridge uses Abhishek's login; the model
  calls (and tokens) stay on Naitik.
- The extension gives each session its own tab group, so it already keeps sessions apart in the browser.

**Config that worked** (`--mcp-config <file> --strict-mcp-config`):
`{"mcpServers":{"abhichrome":{"type":"stdio","command":"claude","args":["--claude-in-chrome-mcp"],"env":{"CLAUDE_CONFIG_DIR":"D:/Claude/.claude-personal/abhishek"}}}}`
- `--claude-in-chrome-mcp` is an internal, undocumented flag (seen in the Claude Code extension); it may
  change with a Claude Code update. Use forward slashes in the JSON (the shell ate `\\`).

**Next:** design is in the chat: profile routing (personal = Abhishek, work = Kaya, fallback on limit),
a lock and queue per Chrome, a Browsers card and status bar item, and a token-light `browser_task`.

## 2026-11-25: an account per window, and chats that load after a switch

**The problem**
- A switch wrote `CLAUDE_CONFIG_DIR` into user-wide settings (`claudeCode.environmentVariables`,
  `terminal.integrated.env.windows`), which every VS Code window shares. So a switch in one window moved
  every window, and the Claude Code extension in every window logged "CLAUDE_CONFIG_DIR changed ...
  refreshing every webview". Chats that were loading were cancelled ("Config cache invalidated",
  "config invalidated mid-launch" in `%APPDATA%\Code\logs\*\window*\exthost\Anthropic.claude-code`).

**What changed** (`extension.js`)
- The account lives in each window's extension host: `process.env.CLAUDE_CONFIG_DIR` (the Claude Code
  extension builds every spawn env as `{...process.env, ...its setting}` and reads it fresh per launch),
  plus `context.environmentVariableCollection` for new terminals. See `useInThisWindow`.
- Where a window starts (`startingDir`): a chat opened for this folder (pendingOpen), else a
  `CLAUDE_CONFIG_DIR` found in the user setting, else this project's last account (workspaceState
  `windowAccount`), else the last account used anywhere (globalState `activeDir`).
- `removeSharedAccountSettings` removes the old user-wide values once. `adoptGlobalSetting` takes over a
  `CLAUDE_CONFIG_DIR` that shows up there again (by hand or from an older version) and removes it after 2 s.
- `nudgeClaude`: adds and removes a `CLAUDE_ACCOUNTS_NUDGE` marker, so the Claude extension in this window
  re-reads its folder; other windows work out the same folder and do nothing. Settings end unchanged.
- `claudeTerminal` uses `strictEnv` with a full env (the window terminal env would otherwise replace the
  account a sign-in or resume terminal asks for).
- `leaveRemovedAccount`: if another window removes this window's account, this window moves to the first one.
- `package.json`: also activates on `onWebviewPanel:claudeVSCodePanel` and the Claude sidebar views, so
  the window account is set before a restored Claude tab starts.

**Verified**
- `node --test test/`: 161 tests, 160 pass, 0 fail, 1 skipped. New: `test/window-account.test.js`
  (6 cases); `test/fresh-user.test.js` now clears an inherited `CLAUDE_CONFIG_DIR`. Reviewer pass done; its findings are fixed and covered by tests.
- Not yet tried in real VS Code windows (the installed copy is still 0.15.0).

**Left to do**
- Package and install, reload every window once, then try: window 1 on account A, window 2 on account B,
  open chats in both, switch in one and check the other keeps its chats and account.
- Uninstall does not write the last account back to user settings, so after uninstalling, Claude Code
  goes back to `~/.claude` until `CLAUDE_CONFIG_DIR` is set again.

**How to run**
- `node --test test/`, then `pnpm dlx @vscode/vsce@3.6.0 package --no-dependencies` and install the .vsix.

## 2026-11-13: capture tool no longer leaks Edge

**What changed**
- `scripts/capture/browser.js`: `close()` used to call `proc.kill()`, which left Edge's helper
  processes running and never deleted the temporary `edge-capture-*` profile in `%TEMP%`
  (about 0.65 GB per run). On 2026-11-12 this had built up to 270 processes (about 5 GB RAM)
  and 13.5 GB of temp folders.
- New `cleanup()` stops every `msedge.exe` whose command line contains this run's profile
  folder, then deletes the folder. It runs from `close()`, when the connection fails, and on
  process exit (so a script that throws before `close()` also cleans up).

**Verified**
- Normal run (launch, load page, `close()`): 0 leftover Edge processes, 0 leftover folders.
- Crash run (throws before `close()`): 0 leftover Edge processes, 0 leftover folders.

**Left to do**
- Nothing for this fix. Uncommitted changes in `media/panel.css`, `media/panel.js` and
  `scripts/capture/check-smooth.js` were already there and were not touched.

**How to run**
- `cd scripts/capture; pnpm install; pnpm run capture`
