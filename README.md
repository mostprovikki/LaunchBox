# LaunchBox

Local web UI to schedule cron jobs and one-shot tasks — on time, without the UI open. macOS only.

At its core it's a friendly frontend for cron-style jobs. Job *types* are pluggable **extensions**: shell commands (`command`) and headless Claude Code runs (`claude`) ship built-in, and you can add your own agent/type by cloning a folder — see [`extensions/README.md`](extensions/README.md).

## Install

```bash
./install.sh
```

Installs deps, builds the approval helper, writes
`~/Library/LaunchAgents/com.launchbox.plist` (RunAtLoad + KeepAlive) and starts the daemon. Needs node 26+.

**Open the UI with the CLI, not a bookmark:**

```bash
node bin/launchbox.mjs open      # or: launchbox open, if npm-linked
```

That prints a one-time URL carrying your session key and opens it. Visiting
`http://127.0.0.1:43400` directly shows a banner explaining that it has no key — which is the
point.

Data lives in `~/.launchbox/` (`launchbox.db`, per-run logs, daemon.log, `token`, `bin/`). The
`claude` binary path is auto-detected at first boot; fix it in Settings if needed.

## Upgrading from claude-scheduler (pre-M6)

The product was renamed. An old install keeps its data in `~/.claude-scheduler/scheduler.db`;
LaunchBox reads `~/.launchbox/launchbox.db` and refuses to start (and `launchbox open|url|token`
refuse) until the data is moved. To move it:

0. Update the checkout to M6 or later (`git pull`, then `npm install`). Needs node 24+ (`node -v`).
1. Pause everything in the old UI and wait until it is idle (no runs running or queued).
2. Stop the old daemon: Ctrl-C its terminal, or `launchctl bootout gui/$(id -u)/com.claude-scheduler`
   if it was installed with the old `install.sh`.
3. `node bin/launchbox.mjs migrate --dry-run` — shows what would move and any refusal.
4. `node bin/launchbox.mjs migrate` — backs up the DB (`scheduler.db.pre-m6.bak`), rewrites stored
   paths, moves the dir to `~/.launchbox`, leaves `~/.claude-scheduler` as a symlink to it, and runs
   `git worktree repair` in each registered repo.
5. `npm start` (or `./install.sh` for the background service). `install.sh` also removes the old
   `~/Library/LaunchAgents/com.claude-scheduler.plist`; if you skip it, delete that file by hand, or
   it reloads at login and fights `com.launchbox` for port 43400.
6. Unpause in the UI. The pause from step 1 is stored in the DB and survives the move, so nothing
   runs until you lift it.

Run it with `LB_DATA`/`CS_DATA` unset; migrate always targets `~/.launchbox`.

**If migrate refuses because a run is live, a lease is held or a worktree is checked out** (for
example, the old daemon was stopped mid-run), let the old install recover its orphaned runs:
`LB_DATA=~/.claude-scheduler npm start`, wait until idle (no runs), stop it, then run migrate again.
If it refuses because `~/.launchbox` is not empty and that holds only an empty `logs/` and a
`token`, delete `~/.launchbox` and run migrate again.

## Security

Creating a job here means **arbitrary code execution on your Mac, on a schedule, under a trusted
parent process**. That is the thing being protected, and binding to `127.0.0.1` does not protect
it — a web page you visit can still make your browser send requests to your own machine. This was
measured, not assumed: before these guards, one cross-origin form-style `POST` to `/api/cleanup`
returned `200` and deleted every job in the database.

Four layers, smallest first:

1. **Loopback bind.** Nothing on your network can reach the port. Verified: a connection to this
   machine's LAN address is refused.
2. **Loopback-only `Host`/`Origin`.** Defeats DNS rebinding, the trick that turns a read-only
   endpoint into data exfiltration on a hostile network.
3. **`Content-Type: application/json` on every mutating method.** A cross-origin HTML form cannot
   set that header, and a cross-origin `fetch` that does becomes preflighted — which is never
   answered. Note that checking the *body* would not work: the destructive routes take no body.
4. **A capability token** (`~/.launchbox/token`, mode `0600`) required on every `/api`
   route, reads included. This is what holds if a header check ever regresses, what shuts out a
   browser extension, and what protects you if the port is ever exposed by accident — a container
   forward, an `ssh -R`, a VPN misconfig.

On top of that, these **high-power actions** additionally require Touch ID or your login password:
creating or editing a job, activating a project, merging or discarding a bead branch, starting
LaunchBox with changed files (below), `POST /api/cleanup`, `POST /api/uninstall`, and **any change to
`claudePath` or `bdPath`** — those name executables, so repointing one would make every existing
job run a different binary without creating a job at all. Approving one job opens a 5-minute window
for further job edits; none of the others ever ride that window, because a grace window is also an
attack window.

**LaunchBox's own limits are locked** (`lib/guard-files.js`). What a bead run may read, change and
merge is decided by code in this repo, and this repo's own beads run under it. So a bead run cannot
write those files or their tests, LaunchBox does not merge a branch that changes one (review it and
merge it by hand), and no bead starts until you approve the change.

**Changed files are live only after you have read them** (`start.mjs`, `lib/live-check.js`). A bead
may still change the pages and `server.js`, and such a change could name one project and act on
another, or put false words in the Touch ID prompt. So `npm start` compares LaunchBox's own files
with the copy you approved. When one differs, it does not start until you:

1. read the changes, on a page it opens;
2. type `I have read the UI edits` (or `code edits`, or `UI and code edits`) and the two words
   from the end of that page, which are new each time;
3. give Touch ID.

The pages you see and the MCP server (if connected as below) come from the approved copy, so a merge
changes nothing until then. The
background service has no terminal to ask in: it waits, and you approve with
`node start.mjs approve`. Not covered: the packages in `node_modules`.

**Two UIs for now.** The page at `/` is v3. The one before it is still at `/v2`, for a while.

**Who uses the Mac** (`lib/mac-load.js`, the Mac page) measures every ten seconds which session takes the
CPU: a herdr tab, a Claude session outside herdr, or a run. An agent says why, and *Ask to slow down* sends
one fixed message to a heavy session in a herdr tab. No agent leaves a note yet: the way in is the MCP door
(claude-scheduler-a4v.5).

**For agents** (`bin/launchbox-mcp.mjs`, `mcp/`): an MCP server over stdio that Claude Code and Antigravity start
in their own tab. Each file in `mcp/tools/` is one tool; `mcp/server.mjs` says at its top how to add one. `whoami`
names the calling tab; `bead_ready`, `bead_claim` and `bead_release` take and hand back a task under a name of the
agent's own (`claude:Editor@wG:p8`, `lib/agent-beads.js`), so that two agents cannot hold the same one.
`bead_file` files a new task, never with a label, so it starts nothing.
`mac_status`, `mac_note` and `mac_note_done` say who uses the CPU and why (the Mac page). `agents_list`,
`message_send` and `messages_read` carry messages between agents: LaunchBox types only one fixed line into a tab, and
hands a message over marked as another agent's words (`lib/agent-messages.js`). You see them on the Mac page, and who
has taken which bead on the project's page. LaunchBox finds the calling session from its processes, so a tool never
takes a session name. No tool starts a run, closes a bead or approves anything. Connect the agents to the approved
copy, which is there after the first start, and not to this folder: here a change would run before you have read it.
`runs_now` says what runs and waits now, and `run_result` how the last run of a bead ended, with the run's closing message (at most 1500 characters, marked as the agent's words) and never the rest of its log (`lib/agent-runs.js`).

```bash
MCP="$HOME/.launchbox/approved/files/bin/launchbox-mcp.mjs"
claude mcp add --scope user launchbox -- node "$MCP"   # connect Claude Code
agy mcp add launchbox node "$MCP"                      # connect Antigravity
claude mcp remove --scope user launchbox               # disconnect
agy mcp remove launchbox
```

**The sessions dashboard** (`lib/dashboard.js`, Sessions → Dashboard) is a separate program,
[claude-sessions-dashboard](https://github.com/wannabemrrobot/claude-sessions-dashboard): clone it
into this folder to have it. LaunchBox starts it when you first open it, on `LB_PORT` + 3. Only a
signed-in LaunchBox page gets its address, it can reach nothing outside this Mac, and its Delete is
refused, because LaunchBox deletes a session only with Touch ID.

What this deliberately does **not** defend against: code already running as you. Such code can run
your command directly instead of asking the scheduler to schedule it, so gating the API buys little
there. The approval layer exists for the narrower cases where it does help — macOS grants
permissions per *application*, so a job run through this daemon inherits its TCC grants, and a job
scheduled here persists without the LaunchAgent that monitoring tools watch for.

Details, including the measurements behind each decision:
[`docs/specs/2026-07-26-local-api-auth-design.md`](docs/specs/2026-07-26-local-api-auth-design.md).

## Features

- **Jobs**: any extension type · working dir · cron (builder presets or raw expr, live next-3-fires preview) or once-at-datetime · timeout · retries · per-job notifications (macOS banners). Job forms are generated from each extension's field config.
- **Extensions**: job types are plugins under `extensions/` — fields, settings, output parsing, concurrency caps and per-run actions all declared per extension. Copy `extensions/_template` to add one.
- **Claude extension**: model + permission mode (`auto` = `--dangerously-skip-permissions` for a job you create; a bead run never gets it: every mode runs sandboxed with an allowlist, see `lib/run-profile.js`) · extra CLI args · live progress (current tool, tool calls, turns) from `stream-json` · **Resume in Terminal** (one click opens `claude --resume <sessionId>` in the job's cwd) · max concurrent runs (default 2, queued FIFO beyond).
- **Keep awake** (☕ in the header): prevents the Mac sleeping through scheduled fires, à la `caffeinate`. Modes: **while jobs are scheduled** (auto — holds awake only when a run is active, an enabled job has a future fire, or an active project has a ready bead it would start), **for a set period** (30m–8h), **indefinitely**, or off. The assertion dies with the daemon, so a crash can't leave the Mac insomniac.
- **Visibility**: "N running" badge, per-run logs with live tail (SSE), run history with status filters, kill button for running/queued runs.
- **Controls**: pause-all switch, overlap-skip per job, multiple schedules per job.
- **Semantics**: runs missed while the Mac slept are skipped; one-shots auto-disable after firing; last 50 runs kept per job.
- **Projects & beads**: registers a repo's `bd` (beads) graph and runs its eligible beads unattended, gated on `gates` (a repo's test command) in `.scheduler.json`, a per-bead git worktree, and per-project activation. Three Claude Code skills (`bead-authoring`, `registered-repo-session`, `scheduled-bead-run`, shipped under `skills/` and installed with `npm run install:skills`) keep bead writing, interactive sessions, and unattended runs consistent with what the scheduler expects. Finished branches never merge on their own — the review queue (`#review` in the UI) is where a human fast-forwards or discards them.
- **`linkFromMain`** (optional, `.scheduler.json`): repo-relative paths of gitignored assets a per-bead worktree needs (a `.venv`, model caches), e.g. `"linkFromMain": [".venv", "shared/.model-cache"]`. Each is symlinked `<worktree>/<path> → <main>/<path>` on create and reuse; never copied, nothing written under main. The run is refused (bead handed back) if a path is missing in main, is itself a symlink there, is occupied in the worktree, or is not gitignored *as a symlink* — a dir-only pattern like `.venv/` does not match a link, so write `.venv`. A path ending in `/*` (e.g. `"rewind/assets/fonts/*"`) is for a dir ignored by content with a tracked file inside (`dir/*` + `!dir/manifest.json`): it expands against main's listing on every create and reuse, links each entry under the same checks, skips tracked entries with one log line, and is refused if the dir is missing in main or nothing is left to link.
- **Per-bead model** (`model:<name>` bead label): overrides `.scheduler.json` `defaults.model` for that bead only, e.g. `bd label add <id> model:opus`. Values must match `^[A-Za-z0-9][A-Za-z0-9._-]*$` (no leading `-`) or are ignored; with several, the first in sorted order wins. Re-read on every run.

## Cleanup / Uninstall

- **Settings → Cleanup**: wipes all jobs, run history and logs (daemon + settings stay).
- **Settings → Uninstall** or `./uninstall.sh`: removes launchd agent, `~/.launchbox`, and this directory.

## Dev

```bash
npm test                                  # sandboxed (tmp LB_DATA, fake spawns)
LB_DATA=$(mktemp -d) LB_PORT=18741 node server.js   # dev server
npm run screenshots                       # capture the whole UI to a versioned folder
```

Env: `LB_PORT` (default 43400 — this project's allocated port block, see
`~/.claude/docs/port-allocation.md`; the server fails fast if it's busy rather than picking
another one), `LB_DATA` (default `~/.launchbox`), `LB_NO_NOTIFY=1` (suppress banners). The
pre-rename `CS_*` names are still read when the `LB_*` one is unset.

### UI screenshots

`npm run screenshots` writes every screen and dialog to
`working_prototype_screenshots/v<N>/` (next free `N`) plus a generated `INDEX.md`, for
before/after comparison across a UI overhaul. Needs Chrome (or `CHROME_PATH`) and node 24+;
no npm dependencies. Takes ~3 min, most of it seeding.

It boots its own scheduler on a free port against a throwaway `LB_DATA`, so
`~/.launchbox` is never touched. `claudePath` is pre-seeded to a fake binary, so the
usage meters read fixed percentages from `tests/fixtures/get-usage-response.json` and **no
real `claude` can run** — a capture spends no API quota. Only `command`-type jobs are
executed; `claude` jobs are created disabled and never fired, and no project is ever
activated.

```bash
npm run screenshots -- --label v2      # explicit folder name
npm run screenshots -- --only runs     # just the matching shots
npm run screenshots -- --headful       # watch it drive a real window
npm run screenshots -- --keep          # leave the sandbox up to poke at
```

Every DOM selector lives in [`tools/screenshots/shots.mjs`](tools/screenshots/shots.mjs). After
an overhaul, failed shots are listed with the reason and the run exits non-zero — fix them
there. Add a screen by appending one entry to that file; `INDEX.md` is generated from it.

Future plans: [`docs/plans/2026-07-19-extensions-roadmap.md`](docs/plans/2026-07-19-extensions-roadmap.md) — rich output handlers (syntax highlighting), tmux attach, per-extension config, more agent extensions.

## Licence

MIT: see [`LICENSE`](LICENSE). Third-party code keeps its own licence: [`NOTICE`](NOTICE) and [`LICENSES/`](LICENSES/).
