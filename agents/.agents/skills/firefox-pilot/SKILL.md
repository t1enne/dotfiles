---
name: firefox-pilot
description: Pilot Firefox through geckodriver — either attach to the user's running window (real logins, cookies, tabs, extensions) or open a new Firefox window and attach to it. The mode is a mandatory user choice, never defaulted. Use when the user wants to drive Firefox with batched actions and compact reads — clicking, filling forms, navigating, scraping, or testing a page. Triggers include "use my Firefox", "drive the running browser", "attach geckodriver", "pilot firefox", "open a Firefox window", "automate my browser session".
allowed-tools: Bash(ffpilot:*), Bash(geckodriver:*), Bash(firefox:*), Bash(python3:*)
---

# Firefox Pilot

`scripts/ffpilot` drives Firefox over Marionette through geckodriver, then exposes one thin CLI. Two modes, chosen by the user every time:

- **connect** — attach to the live window: session state, tabs, logins, extensions survive, nothing re-launched.
- **new-window** — ask Firefox for a fresh window (spawning Firefox with `--marionette` when nothing is listening), then attach.

Run it as `scripts/ffpilot` from this skill directory, or put it on PATH:

```bash
ln -s "$(pwd)/scripts/ffpilot" ~/.local/bin/ffpilot
```

## Mandatory first step — user picks the mode

There is **no default**. Never run `start` until the user chooses one:

| Mode | Command | Meaning |
|---|---|---|
| Connect | `ffpilot start --connect` | Attach to the Firefox window already open. Fails loudly if nothing speaks Marionette on 2828. |
| New window | `ffpilot start --new-window [url]` | Ask Firefox for a new window (launching it with `--marionette` if none is running), then attach. |
| New window, separate profile | `ffpilot start --new-window --fresh-profile [url]` | Same, on a separate profile dir via `--new-instance`. The only safe choice while the user's Firefox is running without Marionette — seed the dir with a copy of their real profile first (see *Profile copy* below). |

Ask exactly once, phrased like: *"Connect to your running Firefox, or open a new window?"* Do not infer from context, do not pick for them, do not fall back from one to the other. `start` with neither flag exits 2; both flags exits 2.

## Preflight gate — `doctor` before `start`, always

```bash
ffpilot doctor      # exit 3 = not drivable yet
```

`doctor` now reports `firefox_running` and a `recommendation`. Read them before launching:

| `firefox_running` | `handshake` | meaning |
|---|---|---|
| 0 | false | clean: `start --new-window` launches Firefox with Marionette |
| >0 | false | **BLOCKED** — see below |
| any | true | drivable: `start --connect` |

**The trap:** when Firefox is already running, the `--marionette` flag is **silently ignored**. A second launch just opens a normal window that no geckodriver can attach to. `start --new-window` refuses this case (exit 3) instead of pretending to work. Do not work around the refusal by hand-rolling a `firefox … --marionette` command **on their profile directory** — it cannot succeed. The sanctioned workaround is a *copy* of their profile in its own directory (path C below), which is exactly what `--fresh-profile` launches.

Four recovery paths. A and B restart the user's browser and discard their tabs, so **the user picks, never you**:

| Path | What | Cost |
|---|---|---|
| **A** | `about:config` → `marionette.enabled=true`, `marionette.port=2828`, then fully quit + reopen Firefox | their tabs/session restart |
| **B** | quit Firefox, relaunch once with `--marionette --marionette-port 2828` | same as A, no pref change |
| **C** | copy their profile, then `ffpilot start --new-window --fresh-profile` | separate process, logins/cookies present; the copy is a snapshot and never syncs back |
| **D** | `ffpilot start --new-window --fresh-profile` on an empty dir | throwaway: no logins, no cookies, no extensions — the user signs in manually |

**Always propose C.** A running second instance on a copy of their profile is the default, not a last resort — it is the only path that leaves their window alone *and* lands you already logged in. C touches nothing of theirs. D only when the copy is impossible or the user explicitly wants a blank slate. Profile dir: `$FFPILOT_PROFILE` (default `/tmp/ffpilot-profile`). Never type credentials into either — hand the login to the user and wait.

### Profile copy — how C is built

Their profile directory is **locked** while their Firefox runs, so it can never itself be a `--marionette` target: a second launch just forwards a window request to the live process and silently ignores the flag. A copy in a *different* directory gets a fresh lock and is fully drivable. `--fresh-profile` runs `--new-instance --profile $FFPILOT_PROFILE`, so seed that directory first:

```bash
PROF=~/.mozilla/firefox/marionette.default      # or: export FFPILOT_PROFILE
SRC=$(sed -n 's/^Default=//p' ~/.mozilla/firefox/profiles.ini | head -1)
rsync -a --exclude 'lock' --exclude '.parentlock' --exclude 'cache2/' \
  --exclude 'startupCache/' --exclude 'shader-cache/' --exclude 'crashes/' \
  --exclude 'minidumps/' --exclude 'datareporting/' --exclude 'saved-telemetry-pings/' \
  "$HOME/.mozilla/firefox/$SRC/" "$PROF/"
```

Live sqlite is WAL-locked mid-write, so a plain `cp` can lose the newest cookies. Copy db + `-wal` + `-shm` to scratch, then back up from there:

```bash
mkdir -p /tmp/ffclone
for db in cookies places permissions; do
  cp "$HOME/.mozilla/firefox/$SRC/$db.sqlite"* /tmp/ffclone/ 2>/dev/null
  sqlite3 "/tmp/ffclone/$db.sqlite" ".backup '$PROF/$db.sqlite'"
done
```

The source stays read-only throughout — never write into it, never delete its `lock`.

Write `$PROF/user.js` with `marionette.port`, `browser.shell.checkDefaultBrowser=false`, `datareporting.policy.dataSubmissionEnabled=false`, `toolkit.telemetry.enabled=false`. Then confirm the copy is real before driving:

```bash
sqlite3 "$PROF/cookies.sqlite" 'select count(*) from moz_cookies'
ss -lntp | grep -E ':28(28|29)'      # pick a free port if the default is taken
```

State both caveats to the user up front: the copy is a one-time snapshot (new logins/cookies in their live profile never arrive, nothing here travels back), and extensions carrying their own credentials may ask to re-authenticate once. Re-copy only with the second instance closed.

## Prerequisites (once)

Firefox must be listening for Marionette:

```bash
firefox --marionette --marionette-port 2828      # or set prefs, then restart
```

Persistent alternative in `about:config`: `marionette.enabled=true`, `marionette.port=2828`.

Verify everything:

```bash
ffpilot doctor          # geckodriver? firefox? port 2828 listening?
```

## Fast path

```bash
ffpilot start --connect                        # or --new-window https://example.com
ffpilot snap                                   # compact @refs of interactive elements
ffpilot batch <<'EOF'
[{"op":"goto","url":"https://example.com"},
 {"op":"click","sel":"#login"},
 {"op":"type","ref":"@4","text":"me@example.com","clear":true},
 {"op":"key","keys":"Enter"},
 {"op":"wait","sel":".dashboard","timeout":8000},
 {"op":"js","script":"return {title:document.title, n:document.querySelectorAll('.row').length}"}]
EOF
ffpilot stop                                   # only when done
```

## WSL → Windows Firefox

Works with WSL2 **mirrored networking**: `127.0.0.1` inside WSL reaches Windows Firefox's Marionette listener, so the Linux geckodriver attaches across the boundary. Verified: `start` 0.17 s, four-op batch 87 ms.

1. Windows Firefox: `about:config` → `marionette.enabled=true`, `marionette.port=2828`, restart.
2. `ffpilot doctor` → expects `"wsl":true`, `windows_firefox`, `marionette_handshake:true`.
3. `ffpilot start --connect` (or `--new-window`, which launches Windows Firefox via `/mnt/c/.../firefox.exe`).

Not mirrored (NAT)? Pass the Windows address: `ffpilot start --marionette-host 192.168.1.20`.

Alternate topology — geckodriver runs on Windows:

```powershell
geckodriver.exe --host 0.0.0.0 --allow-hosts 192.168.1.20 --port 4444
```
```bash
ffpilot start --gecko-host 192.168.1.20 --port 4444   # no spawn, attaches to it
```

Marionette accepts **one client**. If the port is open but the handshake fails, a stale geckodriver still holds the session — kill it, then retry.

## Rules that keep it fast

1. **Batch, never loop the CLI.** Every `ffpilot` call costs a Python start (~30 ms). One `batch` runs N ops in one process against one reused HTTP connection.
2. **Prefer one `js` op over N selector ops.** DOM work inside `execute/sync` is one round trip. `ffpilot js 'return [...document.querySelectorAll("a")].map(a=>a.href)'`.
3. **Snapshot once, then use `@refs`.** `snap` caches elements in `window.__ffp`; `{"ref":"@3"}` skips selector lookup. Re-snap after navigation — refs go stale.
4. **Wait inside the page.** `wait` op polls in-page at 50 ms, one request. Never shell-sleep and re-check.
5. **Read compactly.** `snap` returns ~90-char lines. Never fetch page source or full HTML; return only fields you need from `js`.
6. **Native clicks only.** `click` is one WebDriver click (trusted event), no fallback layer. If it reports `element click intercepted`, close the overlay or dispatch via `js`.
7. **No screenshots unless asked.** Slowest read by far; `raw GET /screenshot` if it is truly needed.

## Command reference

| Command | Purpose |
|---|---|
| `start --connect` | Attach geckodriver `--connect-existing` to the running Firefox, create session, cache state |
| `start --new-window [url]` | New Firefox window (spawning Firefox with Marionette if needed), then attach |
| `start --new-window --fresh-profile [url]` | New window on a separate profile dir (`--new-instance --profile`), bypassing the running-instance block. Seed `$FFPILOT_PROFILE` with a copy of the user's profile so logins survive |
| `stop` | Delete session, kill geckodriver, clear state |
| `status` | Session health, current URL and title |
| `doctor` | Prerequisite checklist, exit 3 if Marionette missing |
| `snap [--limit N] [--json]` | Compact ref-tagged interactive elements |
| `js '<body>' [-e] [-a] [--arg JSON]` | Script with WebDriver body semantics; `-e` wraps as expression, `-a` async |
| `batch [file] [--json] [--quiet]` | JSON op array from file or stdin |
| `op '<json>'` | One op |
| `raw METHOD PATH [BODY]` | Escape hatch to any WebDriver route |
| `shot` (removed) | `raw GET /screenshot` returns base64; no helper ships with the wrapper |

Output is one line per result. Errors exit 2 with the WebDriver error name; setup errors exit 3.

## Op schema

Common: `sel` or `ref` for targeting. Any op accepts `"optional":true` to continue a batch after failure.

```json
[{"op":"goto","url":"..."},
 {"op":"wait","sel":".ready","timeout":8000},
 {"op":"wait","js":"document.readyState==='complete'"},
 {"op":"click","ref":"@2"},
 {"op":"type","sel":"input[name=q]","text":"query","clear":true,"enter":true},
 {"op":"key","keys":"ctrl+a"},
 {"op":"js","script":"return document.title","expr":false,"args":[1],"async":false},
 {"op":"snap"},
 {"op":"tabs"},
 {"op":"newtab","url":"https://..."},
 {"op":"raw","method":"POST","path":"/back"}]
```

That is the whole op set: `goto`, `js`, `click`, `type`, `key`, `wait`, `snap`, `tabs`, `newtab`, `raw`. Removed aliases (`text`, `attr`, `exists`, `back`, `shot`, `sleep`, tabs switching, click fallback) are one `js` or `raw` call each — `ffpilot raw GET /window/handles`, `ffpilot raw POST /window '{"handle":"..."}'`, `ffpilot raw POST /back`.

Routes, latency, ref cache: `references/webdriver.md`.

## Failure modes

| Symptom | Fix |
|---|---|
| `nothing listening on marionette port 2828` | Firefox not started with marionette; set prefs and restart, or rerun `start --new-window` |
| `Firefox is already running (N process(es)) but nothing answers Marionette` | Working as intended. The flag is ignored by a live instance. Offer the user A/B/C/D from the preflight table; C needs no restart and keeps them logged in — make it the default |
| `error: one of the arguments --connect --new-window is required` | Working as intended — ask the user which mode, then pass it |
| `geckodriver exited` | Check `$XDG_RUNTIME_DIR/ffpilot.json.log`; port already used |
| `stale ref` | Page navigated or re-rendered; run `ffpilot snap` again |
| `element click intercepted` | No fallback: close the overlay, or click via `js` |
| Session dead after Firefox restart | Run `start --connect` (or `--new-window`) again |
| `Port is open but the handshake failed` | Another Marionette client (stale geckodriver) is attached; kill it |
| WSL: 127.0.0.1 does not reach Windows | Enable mirrored networking or pass `--marionette-host <windows-ip>` |
| Snapd/Fedora sandbox blocks geckodriver | Run Firefox and `ffpilot` as the same user; use the distro Firefox, not a portal-isolated build |
