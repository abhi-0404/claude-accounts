# Changelog

## 0.27.2

- Background auto-start no longer queues the same account again every 5 minutes when you had already started a session yourself. It now asks for the live usage before it queues a "start now", and an editor that skips an entry shares why. No extra messages were sent by the old behaviour, only log lines and lock files.

## 0.27.1

- Several projects on the same account can use one linked Chrome browser at the same time without breaking each other. Chrome drops Claude's whole tab group when the group's first tab closes, so one chat tidying up took the tabs of every other chat away. That tab now stays open while other tabs are in the group.
- If the group is closed anyway (for example you close its window), each chat gets its page open again in a new tab and is told to repeat its last step. Nothing is repeated by itself.
- Opening a page without naming a tab gives the chat a tab of its own. Before, it used the group's first tab, the same for every chat, or failed when there was no group yet.
- "In use by" now also names the project, since two chats can be on one account.

## 0.27.0

- Several chats, also of different accounts, can use one linked Chrome browser at the same time. Before, they waited for each other. Each chat works in its own tab: a tab another chat uses is refused at once, with the advice to open a new one, and is free again when it is closed, when that chat ends, or after 10 minutes without use. Chats that were already open keep the old behaviour until they are started again.
- Claude's tabs can open in the Chrome window you already have open, not in a separate new one. Press **Open Claude Tabs in the Same Chrome Window** in the Browsers view and pick the Chrome profile. A short guide opens there: Chrome wants the helper to be added by hand, once per profile.

## 0.26.0

- The Session meter shows the time left next to its reset time, like the Week meter: "resets 23:00" with a "10 min left" or "3h 20m left" pill that counts down on its own and hides when the session has reset.

## 0.25.0

- Refresh all shows its progress. While it runs, the header shows a spinner and "3/10", and each account row has a small mark: a dim dot while it waits, a spinning icon while it is asked, a check mark (fades after 3 seconds) when done, a warning icon when it failed (hover for the reason). Automatic refreshes stay quiet, except the spinning icon on the account being asked.
- A click while an automatic refresh is running takes it over at once (two accounts at a time, every account not yet done). The shown account and the one in use go first, then the oldest numbers; an account checked in the last 15 seconds is not asked again. Click the spinning button to stop: checks already asked finish, the rest is dropped (hover says "Stop refreshing").
- After a manual run a short line under the Accounts header says "All 10 accounts refreshed" or "9 of 10 refreshed. Riya failed: Claude gave no numbers", with **Retry failed** (asks only the failed ones). It hides after 8 seconds; the status bar message stays.
- Refreshing one account keeps the old numbers visible and softly pulses the meters until the answer comes (only dimmed when motion is reduced). If nothing changed the age shows "up to date" for a moment; a meter whose number changed flashes once.
- A failed refresh says why in plain words (not signed in or login expired, Claude gave no usage numbers, timed out, could not start Claude, rate limited, otherwise unknown error) with Claude's own message on hover, and a **Retry** button.
- **Fewer sign-outs.** Why accounts got signed out: Claude renews a login whose access token has under 5 minutes left every time it starts, and each renewal spends a single-use key. If the renewal is cut off (a check stopped by a timeout, the PC going to sleep, the network dropping) the key is gone, the next renewal is refused and Claude empties the login. What changed: no refresh (the refresh button, Refresh all, Retry failed, or the sign-in check that runs by itself) starts Claude for a login that needs renewing; it is shown as idle ("8 of 10 refreshed, 2 idle not asked"), and the note says "This login is idle. Checking would renew it." with a **Renew login** button (or **Sign in** when the login has ended). That one deliberate renewal waits up to 4 minutes and never stops Claude while it renews. Renewals for auto-start and the background agent wait 3 minutes after the PC wakes and while Claude's sign-in server does not answer. The MCP check and sharing connectors skip such logins. A login also ends for good on a date fixed at sign-in: you get a warning from 5 days before, and the log names the cause when an account is signed out.
- More sign-out fixes, after a review. Linked Chrome browsers (/chrome) no longer start Claude's bridge for an idle login: the browser call says "the login of Kaya is idle ... open a chat on Kaya, or use Renew login", the Browsers view shows its browsers as "not checked (login idle)", and a chat starting reads Chrome's tool list from a file instead of starting a bridge. A bridge is never killed mid-call: it ends by itself, and keeps running when the chat that started it closes. Checks nobody asked for keep 10 minutes away from a renewal (Claude renews within 5) and look at the login again right before Claude starts. An auto-start that renews a login is never killed (it may take up to 4 minutes, and the editor or the background runner waits for it). A window that opens right after the PC woke, or a background wait that ended late, counts as a wake. Ending a chat, a phone chat or a browser task closes Claude's input first and stops it only after 15 seconds. Renew login pressed while a check runs now runs after it, a login past its end date says once that it has ended (no daily "signed out today"), and the network check goes through HTTPS_PROXY when one is set. A run that renews a login is stopped only after 25 minutes (stuck), and a second one for the same account waits while the first still runs. A click checks a login only with more than 7 minutes left. Ending a chat waits only when its login is near a renewal (otherwise it stops at once, as before), and the chat stays busy until it has ended. Sharing connectors by hand to a login that needs renewing waits after a wake or with no network ("try again in a few minutes"). Browser messages say whether the login ran out or runs out soon, and a chat on the browser's own account is told it renews it itself; the Browsers view says why an account was not asked (idle, renews soon, signed out, being updated).
- Smaller fixes: Stop is not undone by the next automatic run, Retry failed no longer counts as "every account refreshed", an account being checked already is waited for instead of counted twice, "max tokens exceeded" is no longer shown as "not signed in", and the progress and summary are read out once by screen readers.
- Unchanged: automatic checks still never renew an idle login, the 5-minute cadence for every account, and a manual check may still use another window's answer under 10 seconds old.

## 0.24.0

- The History chart now shows who used the account. When someone else used it in the range shown, each 5-hour session bar is stacked (me at the bottom in the chart color, others on top in cyan), and the weekly line is drawn in cyan where others raised it. Hover a bar for "Me (this PC)" and "Others", hover the line for "Last rise by". The legend reads "line: week used 53% (me, others)". Without others in the range the chart looks as before.
- "Others" is now the same cyan in the meters, the chart and the phone page (it was purple in 0.23.0).
- This PC's activity is kept for 14 days instead of 7, so this week and last week can be split. Sessions and weeks older than the activity data are not split (nothing is guessed).
- Fixes to the estimate: replies of helper agents (subagents) now count as this PC's, a reply is no longer counted again for the next rise, and the split is not shown until the first scan has finished. The scan cache is saved and shared by all windows, so a new window reads only what changed.

## 0.23.0

- Usage meters now show who used the quota. If someone else uses the same Claude account (a teammate, another device, the web or phone app), the Session and Week bars split in two: your part keeps the usual color and the rest ("others") is drawn in a second color, with a small "N% others" tag. Hover the meter for "You (this PC)" and "Others (elsewhere)" in percent.
- It is an estimate: Anthropic gives no per-device numbers, so each rise in usage is credited to this PC when Claude Code ran here for that account at that time (chat transcripts of the last 7 days, plus auto-start messages), otherwise to others. Others also includes your own claude.ai web and phone app use. Nothing is shown when others used less than 1%, and the meter looks as before.
- The phone page shows the same split on its account bars.
- Cheap by design: transcripts are read once, then only new lines, and at most every 90 seconds.

## 0.22.0

- New **MCP Servers** view in the Claude Accounts sidebar: every MCP server (from plugins, per-account servers and claude.ai connectors) with whether it is connected, failed or needs authentication, and how many accounts it works in. Open a server to see each account and its error. The worst problems come first.
- The check runs `claude mcp list` for each signed-in account (two at a time) only when you press Check or refresh (never by itself, so opening many windows does not start many checks), and shows how long ago it ran. A result saved less than 10 minutes ago by another window shows at once. Keys in server addresses are hidden. Copy Error Detail copies one account's error.

## 0.21.0

- Auto-start now runs even when no editor is open. A hidden Windows scheduled task checks every 5 minutes (and after sleep or logon) and starts each signed-in account's next 5-hour window the moment the last one ends, so the windows follow one another all day and night. On by default (`claudeAccounts.autoStartInBackground`); turning it or `autoStartAll` off removes the task, and so does uninstalling.
- When a window is due within the next 5 minutes, the check waits for it, so windows start on time instead of up to 5 minutes late.
- A message that fails for a passing reason (no network after wake, Claude not found) is tried again after 10 minutes instead of 3 hours. A full limit still waits 3 hours.
- A reset less than an hour away now shows the minutes left ("40 min left", "resets in 40 min", "40m") instead of "under 1h left", "<1h" or a clock time, in the panel, its tooltips and on the phone. The count updates every second.

## 0.20.0

- Auto-start for every account (on by default, `claudeAccounts.autoStartAll`): each signed-in account gets its next 5-hour window started on its own, right away when none is running, or the moment the current one ends. One tiny message with the cheapest model, as before. A used-up week is skipped, and a failed message is tried again after 3 hours.
- An auto-start that falls while the PC is asleep now runs when it wakes (up to 5 hours late) instead of being dropped. The next auto-starts of that account move so the windows still follow one another.

## 0.19.0

- Phone access: run **Claude Accounts: Pair Phone**, open the address it shows on your phone and type the 6-digit code. The phone stays paired. It never signs in to Claude: every chat runs on the laptop, with the account you pick.
- Each project remembers its account. A new project starts on the signed-in account with the most weekly limit left. One tap moves a chat to another account; the same conversation continues there.
- Permission prompts show on the phone with Allow, Always and Deny. When an account runs out of limit, the chat says so and you pick another.
- The page listens only on this PC and on Tailscale (your private network), never on the local Wi-Fi or the internet, and every request needs the paired key. **Unpair All Phones** locks every phone out. Off until you pair (`claudeAccounts.phone.enabled`).

## 0.18.8

- An account you have not used for hours is no longer signed out by the automatic usage check. Its login had run out, so the check made Claude renew it in the background; when the server refused, Claude emptied the login. Automatic checks now skip a login that has run out (or is about to) and the panel shows it as idle. Pressing refresh, or using the account, renews it as before.
- An account whose login is empty is no longer checked automatically; the panel says to sign in again.
- If an account still loses its login during a check, the log says when its token ran out, when the check started and whether it was automatic, and the panel shows it as signed out right away.

## 0.18.7

- A switch moves every chat in the window to the new account, including an empty new-chat tab whose Claude had already started on the old one (it kept spending the old account).
- Click "In use" to apply that account again: any chat in this window still running on another account reopens on it once its current reply is done. Chats already on it, and chats of other windows, are left alone.
- Which account a chat really uses is read from the running Claude itself, not guessed from the tab. A chat that cannot be matched to a tab for sure is not touched; a message says which chats to reopen.
- A window also checks this once, a few seconds after it opens.

## 0.18.6

- Accounts no longer get signed out when the laptop wakes: every window started Claude for every account at the same moment, and an expired login can be renewed only once. Now one window asks per account, and every other window of every editor uses its answer.
- "Could not refresh just now" shows less often: windows no longer ask for the same account at the same time, and Claude gets time to close.
- Sign In fills in the account's email.

## 0.18.5

- The Accounts header shows when every account was last refreshed ("1m", "4h"), next to its refresh button.
- Every account refreshes by itself every 5 minutes while the panel is open and the window is focused, one at a time (setting `claudeAccounts.autoRefresh`).

## 0.18.4

- Session boxes in the bell card are as long as their time: 2 hours left is 40% of a full 5-hour box, on one scale in every row.
- A closed window no longer writes links into the default Claude folder.

## 0.18.3

- A refresh button in the Accounts header, before the sort arrows: refreshes the usage of every signed-in account.

## 0.18.2

- `/chrome` is faster (it asks only the account that has the browser) and uses fewer tokens: "open <site>" is done by the command itself, and the reply is one or two lines.

## 0.18.1

- `/chrome` takes a task after its first line: "/chrome Abhishek to Kaya", then what to do in that browser.

## 0.18.0

- The header shows the project name alone, with a Browsers section below the accounts: each Chrome browser with the Claude extension, the account it is signed in to, whether it is connected or in use, and the accounts linked to it.
- `/chrome <account> to <browser>` in any chat connects any account to any browser (many to many); `/chrome` lists them. One account at a time uses a browser, others wait.
- The chat icon opens a new Claude Code chat.
- VS Code and Kiro share one account list and the same settings: add, rename, reorder or remove an account in one and the other follows.
- Refresh Everything refreshes the usage of every signed-in account.
- A chat on the default login sees the shared commands and agents too.
- Usage of a session that ended while no window was open is recorded (it was shown as 0%), and an old number no longer replaces a newer one.
- A window keeps its account over a reload even if you never switched in it.
- Links to a shared home that was moved are repaired (chats written through them were not saved).

## 0.17.2

- Switching accounts moves every open chat: a chat tab is found by any of its names, including its latest message (the name Claude shows on the tab). Before, a chat you had continued kept running on the old account.
- Titles added late in a chat of 256 KB to 1 MB are read again.

## 0.17.1

- The panel header names the project this window works in ("Claude Accounts: Kaya AI"), instead of a separate project line inside the panel. No folder open: it says "Accounts".

## 0.17.0

- One local file for every window of every editor: VS Code and Kiro show the same usage history, auto-starts and reminders. Before, each editor kept its own file and its windows overwrote each other, so weeks went missing.
- Earlier weeks are back: what each editor recorded is joined, and an account whose login folder was moved keeps its weeks (matched by its Claude account and organization). Every week kept is listed under "By week" (three years); the chart goes back 26 weeks.
- A crash or a damaged file no longer empties the history: saves are all-or-nothing, with a daily backup.
- The auto-start message uses about 600 tokens instead of 31,000.

## 0.16.0

- The panel shows the project this window works in, as a header above the accounts (hover for the full path).

- When an account shows a weekly alert, every session window left before its reset is ticked for auto-start by itself. Untick any you don't want: it stays unticked. There is no longer a limit on how many auto-starts can be set. Turn it off with the setting `claudeAccounts.autoStartOnAlert`.
- New (not wired into the panel yet): `browser-mcp.js`, a local tool server that lends a Chrome profile to any account. `browser_task` waits its turn (one task per Chrome at a time, first come first served), browses as the profile's account and returns a short answer; `browser_status` shows who is using each profile and who waits.
- Each VS Code window has its own account: switching in one window no longer moves the others, so two projects can use two accounts at the same time. A new window starts on the account used last, a project reopens on its own account, and a chat opened in a new window keeps the account it was opened with.
- Chats open again after a switch in another window. The account used to live in user-wide settings, so a switch anywhere reloaded every Claude chat in every window and cancelled chats that were still loading. It is now kept per window and removed from those settings once.

## 0.15.0

- A chat tab of its own, so the extension runs without any other extension.
- Chats and projects in one section, filtered to the selected account, with a switch for all accounts.
- Usage simplified: two limits up front, history and models one click away. Weekly or monthly history, one frame at a time, with a smooth line, zoom and session hover.
- Usage refreshes by itself while the panel is open, and instantly when you pick another account.
- A bell shows how many sessions still fit before the weekly reset.
- Account pictures use one calm style, with more letters when initials clash.
- Clearer notifications and settings text.
- Models tab lists every model you have used, each once.
- A quiet, rare invitation to rate the extension.
- Screenshots and animations in the README.
- Session windows from now to the weekly reset, with times on hover, and an optional one-shot auto-start.
- The bell card folds to one line, auto-starts show in the status bar, and two test commands let you try the alert and the scheduler.
- The bell card tells you how much of each session to use to finish the week, with a gauge per session window.
- Every session, weekly sample and the models each session used are kept for three years, and can be exported as JSON or CSV.
- One accent colour (your theme's focus colour) across the panel and chat tab, and a tidier type scale.
- The session timeline stays small with many windows: thinner boxes, fewer time labels, day marks.
- Weekly reminder notifications no longer repeat when usage refreshes (a reset on a half hour, like 11:30, used to look like a new week every time), and have a Mute Reminders button.
- Weekly reminder notifications are rare and never repeat on refresh; auto-start sends from one window only and the new session shows right away.
- Opening a chat that another organization wrote offers to continue it with the account that started it, so its saved thinking is not lost.
- Local connectors (MCP servers) added in one account reach all accounts, additive only.
- Hand off a chat to another account with a short summary, so switching accounts does not mean re-reading the whole chat.
- Write Short Project Notes: a read-only, cheap run drafts a short CLAUDE.md for the open project, so every new chat starts with the right context.
- A slow computer no longer makes every account show "Not found": sign-in checks run two at a time with a longer limit and fall back to the recorded account details.
- Usage refreshes every 30 seconds while the panel is open (setting: refreshSeconds).
