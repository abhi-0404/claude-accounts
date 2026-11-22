# Handoff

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
