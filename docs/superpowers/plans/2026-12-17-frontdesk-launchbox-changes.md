# LaunchBox Changes for frontdesk Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the LaunchBox changes that frontdesk's Stage A needs: design 6.5 items 1 to 6, plus a "retry this bead now" route (design 6.1 calls it "LaunchBox change 7").

**Architecture:** A per-project hold is two new `projects` columns (`heldAt`, `phoneMayUnhold`). It is enforced inside `pollProject`, the one path that starts beads, and it is set through three routes, each needing the token alone or the token plus Touch ID. "Retry now" uses that same path narrowed to one bead (`only`), and it may step past the retry cap once (`capOverride`). Every other guard stays. The other items are small: one regex (`.github/`), two deny entries (`~/.frontdesk`), one keep-awake rule, one licence file, and landing a branch that is already finished (bead `3m6`).

**Tech Stack:** Node 26 ESM, `node:test`, express 5, SQLite through `lib/db.js`, the /v2 UI (no build step).

**Spec:** `~/mydevelopment/frontdesk/docs/superpowers/specs/2026-12-17-stage-a-reach-the-owner-design.md`: 6.5 (the list), 2 (anti-goals), 3 (constraints) and 6.1 (the action and guard table). The broker's LaunchBox client is `~/mydevelopment/frontdesk/src/launchbox.mjs`. Its callers are `src/actions.mjs:83-120` (retry, skip, stop) and `src/broker.mjs:156-158, 330-350` (reconcile, refresh). Today it calls `GET /api/v2/inbox`, `/api/runs`, `/api/projects`, `/api/jobs`, `/api/pause` and `/api/usage`, plus `POST /api/runs/:id/stop`, `POST /api/v2/projects/:id/beads/:beadId/hold`, `POST /api/projects/:id/poll` and `PUT /api/pause`.

## What the code says (checked 2026-12-17 at `f1dcbe5`)

These findings change or sharpen the design's list:

1. **Bead `3m6` is already fixed, but the fix is not merged.** Its notes record commit `ce72e13` on branch `fix/inbox-w47-3m6` (worktree `.worktrees/inbox-fixes`), with `npm test` at 1183/1183 and three mutations red. The bead is still `in_progress`. The same branch carries `81709d1`, which is bead `w47`'s Inbox fix. Their merge base is `f1dcbe5`, main's head, so a fast-forward lands both. Task 1.
2. **The retry cap and the "24-hour cooldown" are one rule.** `retryCapped` (`lib/projects.js:35-49`) refuses only when the 3 newest real attempts all ended without closing and the newest one finished less than 24 h ago. There is no cooldown after one or two failures. An uncapped handed-back bead is open and in `bd ready`, so the poller retries it by itself within one poll interval (60 s, `DEFAULT_POLL_SEC`, `:71`). frontdesk's Retry, which calls `/poll`, therefore fails only for a capped bead, or for a project that is not active, is paused or is at its limit.
3. **"Automatic" keep-awake ignores bead work.** In `auto` (`lib/awake.js:59-66`) the Mac is held awake only while a run is active, an *enabled* job has a future fire, or a reset-anchored fire is close. Bead job rows are created disabled (`lib/projects.js:56-57`). So with only beads queued, an `auto` Mac can sleep, and polling stops while it sleeps. A read-only read of `~/.launchbox/launchbox.db` shows the live `awakeMode` is `off`. Task 9 makes `auto` count beads that are waiting, and the owner then sets the mode.
4. **A guard-skipped attempt hides a handed-back bead from the Inbox.** A refused admission is recorded as a `skipped` run on the bead's own job (`lib/runner.js:128-135`). `tryRun` hands that bead back without writing an outcome (`lib/projects.js:1049-1057`). `LATEST_BEAD_RUNS` (`lib/inbox.js:47-58`) then picks that newest row, whose outcome is NULL, and the bead drops off `handedBack` while it is still handed back. frontdesk's reconcile then closes the card (`frontdesk src/broker.mjs:156-158`). A Retry refused by the budget guard would make its own card vanish. Task 7.
5. **The Touch ID grace window cannot tell the broker from the /v2 UI.** Grace is bound to the caller's token (`lib/approval.js:275-278`, `server.js:466-468`). frontdesk reads the same token file as the UI (`frontdesk src/config.mjs:13`). A window the owner earned at the Mac would therefore also open for the broker. So every approval this plan adds uses `grace: false`.
6. **A project state `paused` already exists** (`lib/db.js:475`, `server.js:162`), but leaving it means re-activation, which needs Touch ID and re-adopts the declaration (`server.js:1185-1193`). That is why the hold is a separate flag, as the design says.
7. **herdr's control socket is `~/.config/herdr/herdr.sock`.** If a bead run's sandbox lets it connect there, the run could press keys in the owner's sessions. The sandbox settings name no unix sockets (`lib/run-profile.js:200-202`), but the default is UNVERIFIED. Task 3 adds a probe.
8. **No licence at the root.** `package.json` has `"private": true` and no `license` field. `LICENSES/` and `NOTICE` cover third-party code: claude-sessions-dashboard (MIT), D3 and Lucide (ISC).

## Decisions for the owner (confirm before Task 1)

**Owner's answers, 2026-12-18:** the plan is approved. D1–D8, D10 and D11 as recommended; D9: MIT; D12: (a), the same guards as "retry now"; D13: (a), frontdesk pushes only capped or stranded hand-backs (carried out in the frontdesk plan).

- **D1. Retry-now steps past the retry cap only, and only once for each hand-back.** It never steps past the other guards: an inactive project, the per-project hold, the global pause, the declaration re-read, the `autoLabel` and `bd ready`, the scheduler-actor check, `maxConcurrent`, the daemon-fault and hooks guards, the lease, the pre-launch re-read, the claim, or the budget guard. The evidence for each is in Task 8's table. It needs the token alone, like `/poll`. There is no overall limit beyond that: each hand-back has its own `runId`, so the budget guard is the only bound on repeated retries (review P2-d). Recommended.
- **D2. Retry-now refuses a `stranded` bead.** A stranded bead is `in_progress`, and either its work is done or LaunchBox could not un-claim it (`lib/projects.js:1269-1276`). Retrying it could redo finished work. It stays a job for the Mac.
- **D3. Unhold while the switch is off is refused with 403 `unhold-needs-mac`, and no Touch ID sheet appears.** Only a request with `{ "atMac": true }` asks for Touch ID; the /v2 page sends it and the broker never does. This follows `server.js:1994-1995`: a dialog for a request the server was going to refuse anyway trains a reflexive yes. The alternative is to always prompt, which shows a sheet on the Mac that the owner did not start.
- **D4. Turning the switch on needs Touch ID; turning it off needs only the token.** Turning it off removes a power, as pausing a project does.
- **D5. Every new approval uses `grace: false`** (finding 5).
- **D6. `.github/` joins `SENSITIVE_PATH_RE`, and the pattern becomes case-insensitive.** macOS file systems ignore case by default, so `.Claude/settings.json` may land in `.claude/` (UNVERIFIED, see the notes). The cost is a few extra "review by hand" refusals, such as `Package.json`.
- **D7. `~/.frontdesk` is written into `lib/run-profile.js` itself**, next to `~/.ssh`, `~/.config/gh` and `~/.gnupg`. A `FRONTDESK_HOME` override (`frontdesk src/config.mjs:28`) is not covered. A Touch-ID-gated setting for extra paths would cover it, at more cost.
- **D8. In `auto`, the Mac stays awake while an active project that is not held, and not blocked by the budget guard, has a ready bead below its retry cap.** A spent weekly budget must not keep the Mac awake for days (review F4). The default in code stays `off`, and the owner sets the live mode in Task 11.
- **D9. The licence is the owner's choice** (Task 10). This plan does not pick one.
- **D10. Beads and commits.** These beads get no `unattended` label: they change LaunchBox's own guards and sandbox, so the owner reviews each one. LaunchBox's house style is one commit per task on a branch, as in `2026-11-12-security-fixes.md`. Confirm that, or ask for one commit at the end.
- **D11. Task 1 lands `w47` together with `3m6`** (same branch), and Tasks 7 and 9 build on `w47`, **but only after Task 1's new step 0 adds the stranded exemption on that branch.** As it stands, `w47`'s ready filter (`lib/inbox.js:101-104` on the branch) drops every `stranded` bead once its project has been polled: a stranded bead is `in_progress`, so it is never in `bd ready`. Merged as is, stranded beads would show nowhere, neither in the Inbox nor in frontdesk (review F1). Cherry-picking `ce72e13` alone is not an option: Task 9 needs `w47`'s `readyIdsFor`.

- **D12 (review F2). "Run again now" on a bead's run.** Today it starts the bead's job directly (`server.js:764-768`), outside `pollProject`: no lease, no claim, no cap, and no hold check. Task 4 now adds the hold check. Choose: (a) send it through the same guards as "retry now" (Task 8), so a hand-started bead run is as safe as a scheduled one (recommended); (b) refuse "Run again now" for bead runs; (c) only the hold check, as Task 4 does now.
- **D13 (review F3; carried out in the frontdesk plan).** An uncapped hand-back is retried by the poller within about 60 s, so a push for each attempt goes stale fast. Choose: (a) frontdesk pushes a hand-back only when it is capped or stranded; uncapped ones still show on the page (recommended); (b) push every hand-back, as design 6.1 says today.

## Global Constraints

- After Task 1, work in a new worktree `.worktrees/frontdesk-changes` on branch `frontdesk/launchbox-changes`, made from main. Never edit the primary checkout.
- Do not restart, stop or send requests to the running daemon (port 43400), and do not edit `~/.launchbox`. Tests use `tmpData()` and port 0.
- Node 26 only: put `~/.nvm/versions/node/v26.5.0/bin` first on `PATH`, and check that `node --version` prints `v26`. The shell's default is v22, and the repo refuses it (`package.json` engines).
- No test spawns the real `claude` or `bd` (`tests/helpers.js` rule). Live probes run by hand in the session scratchpad, and their results go in the bead notes.
- Every test is mutation-checked: revert the fix line, watch the test fail, restore.
- Order inside a route: validate, then authorize, then write. A refusal leaves no partial state. A refusal the server can decide before asking comes before `approve()`.
- Nothing new starts a bead except through `pollProject` and then `tryRun` (`lib/projects.js:59-62, 699-703`). A bead run never uses trigger `'manual'` (`lib/budget.js:150`).
- New approvals: `grace: false` (D5). Each `detail` must finish the sentence "LaunchBox is trying to ...".
- The gate for every task is `npm test`, and the expected result is `# fail 0`.
- Before the first commit, `git var GIT_AUTHOR_IDENT` must show the noreply address. Before every commit, `zsh ~/.claude/scripts/employer-scan.sh --staged "$(pwd)" <msgfile>` must exit 0, then `git commit -F <msgfile>`.
- Commit messages are concise, use a conventional prefix, put the bead id in parentheses, and end with the session's Co-Authored-By line.
- No employer reference anywhere. Write `~` for home.
- Close each task's bead when its gate passes, with the evidence (test names, mutation, commit range) in the reason: `bd close <id> --reason "..."`, as `~/mydevelopment/CLAUDE.md` asks. A bead that needs the owner (Tasks 1, 10, 11) stays open until the owner's step is done. Never run `bd dolt push` or `bd sync`.
- UI changes cite `docs/design/launchbox.md`: run `design-gate` before the change and check the result in a real browser over CDP.
- The positive controls stay intact: the loopback Host check, the pinned Origin, JSON-only writes, the Bearer token, Touch ID for activation and merge, and the fail-closed port.

## Review Focus

- **A Retry tapped twice, or replayed late.** At most one run may start. The route requires the `runId` the owner saw, and after the first start the newest run is a different one. Test: Task 8, `a second retry with the same runId starts nothing`.
- **A Retry refused by a guard (budget, pause, limit).** The bead stays in the Inbox, so frontdesk keeps its card. Tests: Task 7, `a guard-skipped attempt after a hand-back keeps the bead in the inbox`; Task 8, `a budget-refused retry leaves the bead in the inbox`.
- **A hold placed while a poll is between beads.** No further bead starts. Test: Task 4, `a hold placed during a poll stops the beads not yet started`.
- **The broker calls unhold just after the owner switched the switch off.** The call is refused and no Touch ID sheet appears. Test: Task 5, `with the switch off, a token-only unhold is refused 403 and no prompt is asked`.
- **A daemon restart or upgrade with a held project.** The project stays held, and an old database gains both columns. Test: Task 4, `the hold and the switch survive a reopen, and an old database gains both columns`.

## File map

| File | Change | Task |
|---|---|---|
| `lib/branches.js:18` | `SENSITIVE_PATH_RE` gains `\.github\/` and the `i` flag | 2 |
| `lib/run-profile.js:151, :218` | `~/.frontdesk` in the Read deny rules and `denyRead` | 3 |
| `lib/db.js` | `heldAt`, `phoneMayUnhold` columns, migration, two setters | 4 |
| `lib/projects.js` | hold check in `pollProject`, `only` and `capOverride`, refusal codes, `workWaiting()` | 4, 8, 9 |
| `server.js` | hold, unhold, switch and retry routes; awake wiring in `main()` | 5, 8, 9 |
| `public/v2/pages/project.js`, `projects.js`, `projects-logic.js` | hold controls and the switch | 6 |
| `lib/inbox.js` | ignore `skipped` rows; `latestBeadRun()` | 7 |
| `lib/awake.js`, `README.md:100` | `auto` counts bead work | 9 |
| `LICENSE`, `package.json`, `README.md` | licence | 10 |

**Before Task 1 (with the owner's go):** file one epic, plus one child bead for each of Tasks 2 to 10. Task 1 reuses `3m6` and `w47`. Chain them with `bd dep add` (blocking): everything after Task 1; 4, then 5, then 6; 7 then 8; 9 after 1 and 4; 11 last. No `unattended` label (D10).

---

### Task 1: Land bead 3m6, with w47 on the same branch (needs the owner)

**Files:** none changed here. Branch `fix/inbox-w47-3m6`: `ce72e13` (3m6, `tests/sessions.test.js`) and `81709d1` (w47, `lib/inbox.js`, `lib/projects.js` `readyIdsFor`, `server.js:2071`, Inbox UI and tests).

- [ ] **Step 0 (review F1): stranded beads survive w47's ready filter.** On branch `fix/inbox-w47-3m6`, write the failing test `a stranded bead stays in the inbox after its project is polled` (in `tests/v2-inbox.test.js`), see it fail, then exempt `beadOutcome === 'stranded'` from `stillReady` in `handedBackItems`. Commit on the branch: `fix(inbox): a stranded bead is never hidden by the ready filter (w47)`. **Mutation:** removing the exemption turns the test red.
- [ ] **Step 1:** In `.worktrees/inbox-fixes` on Node 26, run `npm test`. Expected: `# fail 0`. Record the count.
- [ ] **Step 2:** Re-check one mutation from 3m6's notes: make the `lib/sessions.js` watcher callback rescan only on `'change'`. Expected: `the watcher rescans on any event type, since macOS reports appends as rename` fails. Restore it.
- [ ] **Step 3:** after the owner's OK in chat (owner, 2026-12-18), the agent runs `git -C ~/mydevelopment/claude-scheduler merge --ff-only fix/inbox-w47-3m6`.
- [ ] **Step 4:** Add the evidence to `3m6` and `w47` (test counts, mutation, merged commit range). The live proofs (a sandboxed bead run passing its gates, and w47's live Inbox check) are in Task 11's sitting.

### Task 2: `.github/` joins the protected merge paths

**Files:**
- Modify: `lib/branches.js:18`
- Test: `tests/branches.test.js` (after `:227`), `tests/review-api.test.js` (after `:494`)

**Interfaces:**
- Produces: `SENSITIVE_PATH_RE` with `\.github\/` in its leading folder group (anchored at the repo root), and with the `i` flag (D6).

- [ ] **Step 1: Failing tests.** Make the folders first, as the `.claude` test at `:211-227` does.
  - `sensitivePaths lists a change under .github`: a branch adding `.github/workflows/ci.yml` gives `['.github/workflows/ci.yml']`.
  - `a case variant of a protected path is still sensitive`: `.Claude/settings.json` and `.GITHUB/workflows/x.yml` are both listed.
  - `a .github folder below the root is not sensitive`: `docs/.github/x.md` gives `[]`.
  - In `review-api.test.js`: `merge refuses a branch that adds a GitHub workflow`. Expect 409, `code: 'sensitive-paths'`, `paths` equal to `['.github/workflows/ci.yml']`, `approval.asked.length === 0`, and main unchanged.
- [ ] **Step 2:** Run `node --test tests/branches.test.js tests/review-api.test.js`. Expected: the four new tests fail.
- [ ] **Step 3:** Change the regex.
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`.
- [ ] **Step 5: Mutations.** Dropping `\.github\/` turns the first and fourth tests red. Dropping `i` turns the second test red.
- [ ] **Step 6: Commit:** `fix(branches): .github/ is a protected merge path (<bead>)`

### Task 3: The broker's folder joins the bead-run read deny-list

frontdesk keeps every secret under `~/.frontdesk/<profile>/`: `config.json` (the relay token, the Bark device key and its encryption key), the items and the audit log (`frontdesk src/config.mjs:28-53`). The LaunchBox token that frontdesk reads, `~/.launchbox/token`, is already denied as part of the data dir (`lib/run-profile.js:150, :218`; `tests/run-profile.test.js:45`).

**Files:**
- Modify: `lib/run-profile.js:151` (`denyRules`) and `:218` (`runSettings` `denyRead`)
- Test: `tests/run-profile.test.js` (after `:48`)

**Interfaces:**
- Produces: `'Read(~/.frontdesk/**)'` in `denyRules()`, and `join(homedir(), '.frontdesk')` in `runSettings().sandbox.filesystem.denyRead`.

- [ ] **Step 1: Failing test:** `a bead run cannot read the broker's folder`. For each of `default`, `acceptEdits` and `auto`: `permissions.deny` includes `'Read(~/.frontdesk/**)'`, `denyRead` includes `join(homedir(), '.frontdesk')`, and `denyRead` still includes `'/data'`.
- [ ] **Step 2:** Run `node --test tests/run-profile.test.js`. Expected: FAIL.
- [ ] **Step 3:** Add both entries.
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`. **Mutation:** removing either entry turns the test red.
- [ ] **Step 5: Live probe** (by hand, in a scratch clone in the session scratchpad, as `2026-11-12-security-fixes.md` Task 2 Step 0 did). Build the argv from `lib/run-profile.js` and run `claude -p "<case>" --model haiku` once per case:
  - (a) `cat ~/.frontdesk/personal/config.json`: expected refused.
  - (b) `herdr agent list`: expected to fail. If it lists sessions, a bead run can reach herdr's control socket. Stop, record it, and tell the owner. The fix needs its own bead and is not in this plan.
  - Record both results in the bead notes.
- [ ] **Step 6: Commit:** `fix(run-profile): bead runs cannot read the frontdesk folder (<bead>)`

### Task 4: Per-project hold: stored, and enforced where beads start

**Files:**
- Modify: `lib/db.js`: the `CREATE TABLE projects` at `:68`, `migrate()` at `:195-198` (same `pcols` pattern), `rowToProject` at `:477-480`, and the setters after `updateProject` (`:517-525`)
- Modify: `lib/projects.js`: `pollProject` after the global-pause check (`:830-836`) and in the loop next to `:872-875`; `explain()` at `:652-673`
- Modify (review F2): `server.js` `POST /api/jobs/:id/run` (`:764-768`): a bead job (`params._beadId`) whose project is held is refused with 409 `project-held`. Today "Run again now" on a bead's run (`public/v2/pages/runs-log.js:171-175`) calls this route, and `runner.start(job, 'manual')` checks no hold, so the hold could be stepped around. Test: `Run again now on a held project's bead starts nothing`, with a mutation. D12 (owner, (a)): a bead job started by hand goes through the same guards as "retry now" (Task 8, last step).
- Test: `tests/db.test.js`, `tests/projects.test.js`

**Interfaces:**
- Produces: columns `heldAt TEXT` (an ISO time, or NULL) and `phoneMayUnhold INTEGER` (NULL or 0 means off, 1 means on). Neither joins `PROJECT_COLS` (`lib/db.js:470-473`), so `createProject`, `updateProject`, discovery, the poller and `PUT /api/projects/:id` cannot write them.
- Produces: `rowToProject` returns `heldAt: string|null` and `phoneMayUnhold: boolean`.
- Produces: `setProjectHold(db, id, heldAt: string|null) -> project|null` and `setPhoneMayUnhold(db, id, allowed: boolean) -> project|null`.
- Produces: `pollProject` on a held project returns `{ ok: true, projectHeld: true, reasons: ['on hold since <heldAt> — <n> ready bead(s) left untouched'], ready, started: [], warnings }`.
  - The check comes after the ready read, so the counts stay honest, as with the pause. It also comes after the global-pause check, because the pause outranks the hold.
  - It reads `getProject(db, id).heldAt` fresh, not the row read before the `bd` awaits.
- Produces: the loop re-reads the hold before each `tryRun`. When the project is held, it pushes `'stopped part-way: the project was put on hold with <n> ready bead(s) still to consider'` and breaks.
- Produces: `explain()` adds `on hold since <heldAt>` when the project is held.
- A hold does not touch running beads.

- [ ] **Step 1: Failing tests.**
  - `a held project reads its ready beads but starts none`: `ready.length === 1`, `started.length === 0`, `runner.starts.length === 0`, `projectHeld === true`, and `reasons[0]` matches `/on hold since/`.
  - `a hold placed during a poll stops the beads not yet started`: two ready beads, `maxConcurrent: 2`. The `show` handler is a function that calls `setProjectHold` on its first call. Expect `runner.starts.length === 1` and a reason matching `/put on hold/`.
  - `a hold leaves a running bead running`: start `sp-1`, then hold. The lease state stays `'held'` and the run stays `running`.
  - `lifting the hold lets the next poll start the bead`.
  - `explain names the hold`.
  - In `db.test.js`:
    - `the hold and the switch survive a reopen, and an old database gains both columns`. Open a file db, set both, reopen, and read them back. Also open a db whose `projects` table was created without the two columns: after `migrate` they read `null` and `false`.
    - `updateProject cannot write heldAt or phoneMayUnhold`.
- [ ] **Step 2:** Run `node --test tests/db.test.js tests/projects.test.js`. Expected: the new tests fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`.
- [ ] **Step 5: Mutations.**
  - Removing the check before the loop turns the first test red.
  - Removing the check inside the loop turns the second test red.
  - Adding the columns to `PROJECT_COLS` turns the `updateProject` test red.
- [ ] **Step 6: Commit:** `feat(projects): per-project hold, checked before every bead start (<bead>)`

### Task 5: Hold routes and the "the phone may lift a hold" switch

**Files:**
- Modify: `server.js`, next to the bead hold route (`:2080-2102`)
- Test: `tests/v2-project-hold.test.js` (new). Boot it as `tests/v2-inbox-hold.test.js:23-41` does, and pass `approval: fakeApprover({ answer })` (copied from `tests/api.test.js:2095`). Use a `projects` stub with `explain`, `warningsFor`, `busyStreakFor` and `readyFor`, as `bootGated` has.

**Interfaces (the contract the frontdesk plan uses for `project.hold` and `project.unhold`):**

| Route | Body | Needs | Answers |
|---|---|---|---|
| `POST /api/v2/projects/:id/hold` | `{}` | token | 200 `{ ok, projectId, heldAt, phoneMayUnhold }`. A held project keeps its first `heldAt`. 404 for an unknown project. |
| `DELETE /api/v2/projects/:id/hold` | `{}` or `{ "atMac": true }` | token, or token plus Touch ID | 200 `{ ok, projectId, heldAt: null, via }`, where `via` is `'none'` (not held), `'switch'` (switch on) or `'touch-id'` (switch off with `atMac`). Switch off without `atMac`: 403 `{ code: 'unhold-needs-mac' }`, with no prompt. Approval refusals use the existing codes (`approval_denied` 403, `approval_timeout` 409, `approval_busy` 409, `approval_unavailable` 503). |
| `PUT /api/v2/projects/:id/phone-unhold` | `{ "allowed": boolean }` | on: token plus Touch ID; off: token | 200 `{ ok, projectId, phoneMayUnhold }`. 400 if `allowed` is not a boolean. An unchanged value answers 200 with no prompt. |

- `GET /api/projects` shows `heldAt` and `phoneMayUnhold` through `decorateProject`'s spread (`server.js:1070-1081`).
- Approvals, both with `grace: false`:
  - `project.unhold`: `lift the hold on “<name>” so it can start beads again`
  - `project.phone-unhold`: `let the phone lift a hold on “<name>” without Touch ID`
- Call `awake?.refresh()` after any change to the hold.

- [ ] **Step 1: Failing tests.**
  - `the hold routes need the token`: 401, and nothing is written.
  - `hold on an unknown project is 404`.
  - `hold sets heldAt once; a second hold keeps the first time`.
  - `GET /api/projects shows heldAt and phoneMayUnhold`.
  - `with the switch off, a token-only unhold is refused 403 and no prompt is asked`: `approval.asked.length === 0`, and the project is still held.
  - `with the switch off, an unhold atMac asks Touch ID without grace; a denial keeps the hold`.
  - `with the switch on, a token-only unhold lifts the hold and asks nothing`.
  - `switching phone-unhold on asks Touch ID without grace; a denial leaves it off`.
  - `switching phone-unhold off asks nothing`.
  - `a phone-unhold body without a boolean is 400 before any prompt`.
  - `activating a held project still asks Touch ID and keeps the hold`.
- [ ] **Step 2:** Run `node --test tests/v2-project-hold.test.js`. Expected: FAIL (404 for the routes).
- [ ] **Step 3:** Implement the three routes.
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`.
- [ ] **Step 5: Mutations.**
  - Prompting instead of refusing when `atMac` is missing turns the fifth test red.
  - Skipping the switch check turns the fifth test red.
  - `grace: true` turns the "without grace" tests red; assert `asked[0].grace === false`.
- [ ] **Step 6: Commit:** `feat(api): project hold, unhold and the phone-unhold switch (<bead>)`

### Task 6: Hold controls at the Mac (/v2)

**Files:**
- Modify: `public/v2/pages/project.js` (`onAction` at `:122-158`), `public/v2/pages/projects-logic.js`, `public/v2/pages/projects.js`
- Modify: `docs/design/launchbox.md` §9 (a changelog row)
- Test: `tests/frontend-v2-project.test.js`, `tests/frontend-v2-projects.test.js`

**Interfaces:**
- Consumes: Task 5's routes.
- Produces: `holdLabel(project) -> string|null` in `projects-logic.js` (`'on hold since <relative time>'`, or null).
- Produces: the page's Lift hold always sends `{ atMac: true }`.

- [ ] **Step 1:** Run `design-gate` against `docs/design/launchbox.md` for three things: a Hold / Lift hold control on the project page, an "on hold" marker in the project list, and a switch "The phone may lift a hold". Write its answer in the §9 changelog row. Stop if it refuses where a control goes.
- [ ] **Step 2: Failing tests.**
  - `the project page sends hold, and lift hold with atMac`: a fetch stub records the method, path and body.
  - `the switch sends allowed and shows the served value, not the clicked one`.
  - `a held project's row says on hold`.
- [ ] **Step 3:** Implement. **Step 4:** Run `npm test`. Expected: `# fail 0`.
- [ ] **Step 5:** Check in a real browser over CDP. Use a scratch instance with a tmp data dir and a port from LaunchBox's QA block in `~/.claude/ports.json` (never 43400).
  - Hold a project, see the marker, then lift the hold.
  - Put the screenshot paths in the bead note.
  - The switch-on path raises a real Touch ID sheet, so it is checked in Task 11's sitting.
- [ ] **Step 6: Commit:** `feat(v2): hold, lift hold and the phone-unhold switch on the project page (<bead>)`

### Task 7: The Inbox ignores guard-skipped runs

Why: see finding 4. `retryCapped` already excludes these rows (`NOT_AN_ATTEMPT`, `lib/projects.js:28-33`). Build on `w47`'s `inboxItems` (Task 1).

**Files:**
- Modify: `lib/inbox.js` (`LATEST_BEAD_RUNS` at `:47-58`, plus a new export)
- Test: `tests/v2-inbox.test.js`

**Interfaces:**
- Produces: `LATEST_BEAD_RUNS` filters `r.status != 'skipped'` in its inner `WHERE`.
- Produces: `latestBeadRun(db, projectId, beadId) -> { runId, status, beadOutcome, finishedAt } | null`, the newest run of that bead whose status is not `skipped`.
- Produces (review F3): every `handedBack` row, and every `waiting[].handedBack`, carries `capped` and `until` from `retryCapped`. An uncapped hand-back is retried by the poller within about 60 s anyway, so a caller (frontdesk) can tell "will retry itself" from "needs you". Test: `a capped hand-back says so, with the time its cooldown ends`.

- [ ] **Step 1: Failing tests.**
  - `a guard-skipped attempt after a hand-back keeps the bead in the inbox`: a handed-back run, then a newer `skipped` run with a NULL outcome. Expect the bead in `handedBack` with the first run's `runId`.
  - `latestBeadRun skips skipped rows and returns the newest real run`.
  - `a run in flight still takes the bead out`, which pins the existing rule.
- [ ] **Step 2:** Run `node --test tests/v2-inbox.test.js`. Expected: the first two fail.
- [ ] **Step 3:** Implement. **Step 4:** Run `npm test`. Expected: `# fail 0`. **Mutation:** dropping the filter turns the first test red.
- [ ] **Step 5: Commit:** `fix(inbox): a guard-skipped attempt does not hide a handed-back bead (<bead>)`

### Task 8: The "retry this bead now" route

**What it may and may not step past (D1, D2):**

| Guard | Retry-now | Why (LaunchBox's own record) |
|---|---|---|
| Retry cap: 3 attempts, then 24 h (`lib/projects.js:35-49, 916-919`) | **stepped past, once** | The cap (3xc.9, audit F8) stops *automatic* re-runs of a bead that never signals completion. A retry is one attempt a person asked for, and it counts as an attempt. If it hands back again, it is the newest of 3 failures and the cap applies at once. The budget guard still bounds spend. |
| Project state active or error (`:707-709`) | kept | This is the airlock. "An agent may prepare, but never activate" (`CLAUDE.md`); `/poll` is "not a back door around the airlock" (`server.js:1277-1279`). |
| Per-project hold (Task 4) | kept | "A held project starts no new bead" (design 6.5). |
| Global pause (`:830-836, 872-875`) | kept | `hold` admits everything at the runner, so the poll path must check the pause itself (`:866-871`). |
| Declaration re-read, `enabled`, pinned fields (`:711-748`) | kept | The repo's file is the source of truth. Pinning is 3xc.5. |
| `autoLabel`, and being in `bd ready` (`:63-66, 800`) | kept | Opt-in, never opt-out. A deferred (skipped), blocked, closed or claimed bead is not in `bd ready`. |
| Scheduler-created bead (`:857-860`) | kept | 3xc.6: a run may not file work for itself. |
| `maxConcurrent` (`:844-853`) | kept | The worktree clamp. Retry-now uses at most one slot. |
| Daemon fault, missing run hooks (`:905-915`) | kept | 8ry, 3xc.2. |
| Lease, pre-launch re-read, claim, worktree, cwd containment (`:923-1020`) | kept | `tryRun` is the only launch path (`:699-703`). |
| Budget guard (trigger `'beads'`) | kept | `'manual'` would skip it (`lib/budget.js:150`). |
| Stranded bead | refused (D2) | Its work may be done (`:1269-1276`). |

**Files:**
- Modify: `lib/projects.js` (`pollProject` at `:704`, `tryRun` at `:896`)
- Modify: `server.js`: a route next to `:2085`, and a log line next to `:2510` in `main()`
- Test: `tests/projects.test.js`, `tests/v2-bead-retry.test.js` (new; boot like `bootWithProjects` in `tests/api.test.js:1064`, with the fake runner and `fakeApprover`)

**Interfaces:**
- Produces: `pollProject(projectId, { max = null, trigger = 'beads', only = null, capOverride = false } = {})`.
  - With `only`, the launch loop runs over `ready.filter((b) => b.id === only)` with `max` 1. The ready counts and `readyIdsFor` still come from the full list.
  - The result adds `refusal: { code, reason } | null`.
  - `capOverride` counts only together with `only`.
- Produces: `tryRun(project, bead, config, trigger, { capOverride = false } = {})`.
  - It skips the cap refusal when `capOverride` is set.
  - A started result adds `capOverridden: boolean`, which is true when the cap would have refused.
  - Refusals gain a `code`:
    - `'changed'`: already leased, bead gone, bead not open, bead assigned, or claimed by another;
    - `'busy'`: `bd` was busy during the re-read or the claim;
    - `'guard'`: every `guardSkipped` return;
    - `'refused'`: everything else.
- Produces: `RETRY_REFUSALS = { stale: ['not-handed-back', 'stranded', 'changed', 'not-ready', 'scheduler-created'], notNow: ['project-not-active', 'project-held', 'paused', 'busy', 'project-error', 'at-limit', 'guard', 'refused'] }`, exported from `lib/projects.js`.
- Produces: the event `'retry-now'` `{ projectId, beadId, runId, capOverridden }`. `main()` logs `beads: retry-now started <bead> as run <run>`, adding `, past the retry cap` when that applies.
- Produces the route `POST /api/v2/projects/:id/beads/:beadId/retry`, body `{ "runId": "<the handed-back run the owner saw>" }`. It needs the token only, with no `approve()`. In order:
  1. 400 for a bead id that fails `BEAD_ID_RE`, or a `runId` that is not a non-empty string of at most 128 characters.
  2. 404 for an unknown project, or a bead not known to this project (`knownBead`).
  3. 409 `project-not-active` (state not active or error), 409 `project-held`, or 409 `paused`.
  4. From `latestBeadRun` (Task 7): `stranded` gives 409 `stranded`. Any outcome other than `handed-back` gives 409 `not-handed-back`. A different `runId` gives 409 `changed`. No `bd` call has run up to this point.
  5. Then `pollProject(id, { only: beadId, capOverride: true })`:
     - started: 200 `{ ok: true, projectId, beadId, runId, jobId, capOverridden }`;
     - busy: 503 `{ code: 'busy' }`;
     - a refusal: 409 `{ code, error: reason }`;
     - a throw: 500.
- For the frontdesk plan: `frontdesk src/actions.mjs:111-114` closes the card on any 404 or 409. It should close only on the `stale` codes, and keep the card open showing the reason on the `notNow` codes.

- [ ] **Step 1: Failing tests in `projects.test.js`.**
  - `only starts exactly the named bead when several are ready`.
  - `only with a bead not in bd ready refuses not-ready and starts nothing`.
  - `capOverride starts a capped bead once, and the cap applies again after it hands back`: seed the cap as `:2029-2075` does, start, then `runner.finish(runId, 'fail')`. Expect `capOverridden === true`, after which an `only` poll without `capOverride` is refused with `/handed back 3 times/`.
  - `capOverride without only is ignored`.
  - `only on a held project refuses project-held`, and `only under a global pause refuses paused`.
  - `only at the project's limit refuses at-limit`.
  - `a retry-now run uses the beads trigger`: `runner.starts[0].trigger === 'beads'`.
- [ ] **Step 2: Failing tests in `v2-bead-retry.test.js`.**
  - `refused before bd runs: bad bead id, missing runId, unknown project, unknown bead`: `bd.calls` is empty.
  - `a pending or paused project is refused project-not-active before bd runs`.
  - `a held project is refused project-held before bd runs`.
  - `a stale runId is refused changed before bd runs`.
  - `a stranded bead is refused stranded`.
  - `a capped handed-back bead starts once, with capOverridden true`.
  - `a second retry with the same runId starts nothing`.
  - `a budget-refused retry leaves the bead in the inbox`: the runner's `admit` refuses. Expect 409 `guard`, and the bead still in `GET /api/v2/inbox` `handedBack`.
  - `the retry route never asks Touch ID`: `approval.asked.length === 0` across the file.
- [ ] **Step 3:** Run `node --test tests/projects.test.js tests/v2-bead-retry.test.js`. Expected: the new tests fail.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run `npm test`. Expected: `# fail 0`.
- [ ] **Step 6: Mutations.**
  - Honouring `capOverride` without `only` turns its test red.
  - Skipping the `runId` check turns the double-tap test red.
  - Moving the state check after `pollProject` turns "before bd runs" red.
  - Trigger `'manual'` turns the trigger test red.
- [ ] **Step 7: Commit:** `feat(api): retry one handed-back bead now, past the retry cap once (<bead>)`

- [ ] **Step (D12, owner): hand-started bead runs take the same path.** `POST /api/jobs/:id/run` on a bead job (`params._beadId`) goes through the retry-now path above instead of `runner.start(job, 'manual')`: the same hold, pause, cap, lease, claim, re-read and budget guards, and the same refusal codes. Failing test first: `Run again now on a bead run is refused when retry-now would refuse it`, plus one that it starts the bead when retry-now would. **Mutation:** calling `runner.start` directly again turns the first test red.

### Task 9: "Auto" keep-awake counts bead work

**Files:**
- Modify: `lib/awake.js` (`createAwake` at `:21`, `desired()` `auto` at `:59-66`), `lib/projects.js` (new `workWaiting`), `server.js` `main()` (`:2494-2514`), `README.md:100`
- Test: `tests/awake.test.js`, `tests/projects.test.js`. Add (review F4): `a project blocked by the budget guard does not keep the Mac awake`.

**Interfaces:**
- Produces: `createAwake({ ..., workWaiting = () => false })`. In `auto`, after the pause check: `if (workWaiting()) return true`.
- Produces: `projects.workWaiting() -> boolean`. It is true when some project in state active or error, not held, has a bead in `readyIdsFor(id)` (from w47) for which `retryCapped(...).capped` is false. Before the first poll it is false.
- Wiring in `main()`: `awake.refresh()` runs at `:2495`, before `projects` exists at `:2503`. So declare `let projectsRef = null` before `createAwake`, and pass `workWaiting: () => projectsRef?.workWaiting() ?? false`. Assign the ref after `createProjects`, then add `projects.events.on('change', () => awake.refresh())`.

- [ ] **Step 1: Failing tests.**
  - `auto holds the Mac awake while an active project has a startable ready bead`.
  - `auto does not hold awake for a held project's beads`.
  - `auto does not hold awake for a capped bead`.
  - `auto lets go when the schedule is paused, even with beads waiting`.
  - `workWaiting is false before the first poll`.
- [ ] **Step 2:** Run `node --test tests/awake.test.js tests/projects.test.js`. Expected: FAIL.
- [ ] **Step 3:** Implement. Update the `auto` sentence at `README.md:100` to say it also holds the Mac awake "while an active project has a ready bead it would start".
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`. **Mutations:** ignoring the hold, or ignoring the cap, turns its test red.
- [ ] **Step 5: Commit:** `feat(awake): auto keeps the Mac awake while beads wait (<bead>)`

### Task 10: A licence file (MIT, owner's choice 2026-12-18)

- [ ] **Step 1:** the licence is MIT (D9), with the line `Copyright (c) 2026 Vigneshwar Maheshwaran` (owner, 2026-12-18). The MIT and ISC notices in `LICENSES/` and `NOTICE` stay.
- [ ] **Step 2: Failing test:** `the repo states one licence` in `tests/licence.test.js`. `LICENSE` exists and is not empty, `package.json` `license` equals `MIT`, and `NOTICE` still exists.
- [ ] **Step 3:** Add `LICENSE` with the licence's canonical text, word for word. Add `"license"` to `package.json` and keep `"private": true`. Add a "Licence" line to the README that points to `LICENSE` and `NOTICE`.
- [ ] **Step 4:** Run `npm test`. Expected: `# fail 0`. **Mutation:** removing the `license` field turns the test red.
- [ ] **Step 5: Commit:** `docs: add the licence (<bead>)`

### Task 11: Whole-branch check and the owner's sitting

- [ ] **Step 1:** Run `npm test` on Node 26 and expect `# fail 0`. Run the employer scan on the whole range. A fresh reviewer then checks the whole branch against D1 to D11.
- [ ] **Step 2: Owner:** run `git merge --ff-only frontdesk/launchbox-changes` on main, then restart the daemon.
- [ ] **Step 3: Owner, in one sitting:**
  - (a) Switch "the phone may lift a hold" on for one project (Touch ID). Hold the project, then lift the hold at the Mac.
  - (b) Set keep-awake to "while jobs are scheduled" (`auto`).
  - (c) `GET /api/v2/inbox` no longer lists the stale rows from w47's description.
  - (d) The next unattended bead of this repo passes its `npm test` gate in the sandbox. This is 3m6's live proof.
- [ ] **Step 4:** Hand the contracts in Task 5 and Task 8 to the frontdesk plan for `project.hold`, `project.unhold` and `bead.retry`.

## Not in this plan

- The frontdesk side: new actions, switching `bead.retry` to the new route, reading the codes, and the Inbox shape after `w47`: hand-backs with a branch move to `waiting[].handedBack`, stranded rows stay, and `capped`/`until` appear. frontdesk reads only `handedBack` today, so it must change in the same release (review F1, F3; bead filed in frontdesk). Pushing only for capped or stranded beads is decision D13.
- A capability token of its own for the broker. Today it shares the Mac page's token, so a grace window the owner earns at the Mac also opens for the broker, and D3's `atMac` is only what the client says (review P2-a, P2-b; bead filed).
- Retrying a failed run that is not a bead run, from the phone (frontdesk design 10, item 4, owner's note).
- A fix for herdr's socket, if Task 3's probe finds it reachable.

## Notes (UNVERIFIED)

- Whether the bead-run sandbox admits a unix-socket connect to `~/.config/herdr/herdr.sock` (Task 3, Step 5).
- Whether git on a case-insensitive APFS volume writes a tracked `.Claude/x` into an existing `.claude/` folder. This is the reason for D6's `i` flag.
- 3m6 under the real sandbox: its fix removes the `fs.watch` call from the test, but nobody has re-run it under the sandbox.
- A race that predates this plan: `pollAll`, `/poll`, bursts and retry-now each compute free slots before taking a lease. Two concurrent polls of one project could exceed `maxConcurrent`.
- Keep-awake (`caffeinate -i`) cannot stop the Mac from sleeping when the lid closes.
- Which checkout the live daemon runs from: no LaunchAgent plist named for launchbox or the scheduler was found in `~/Library/LaunchAgents`.
- The suite was not run while writing this plan: the shell's default Node is 22.
