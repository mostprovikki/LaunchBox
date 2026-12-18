# Merge triage: design

Date: 2026-12-18. Status: draft for the owner's approval. Bead: `claude-scheduler-xmw`.

## 1. Intent

The owner, 2026-12-18: "I want the agent itself to merge the items that are simple enough. If anything is very complex, involves a lot of parts, definitely needs a human review, then I would take it upon myself and do the merge myself ... since we already build enough test gates, merging can be done automatically ... after a bead is closed, [LaunchBox] decides if it can be merged automatically, if it needs a simple approval from me, or if it needs a detailed review from me, based on that it can proceed."

Why: finished branches wait for the owner today, even when they are trivial. The owner wants to give attention only to changes that are complex or risky.

## 2. Goals, non-goals, anti-goals

**Goals**

1. Within a few minutes of LaunchBox closing a bead, its branch has one of three outcomes: **auto-merge**, **quick OK** or **full review**. That outcome is then carried out.
2. An auto-merge needs no action from the owner. The owner hears of every auto-merge and can undo it with one command.
3. A quick OK is one action. Today it is Touch ID on the Mac page. Once frontdesk's relay is sealed, it is one tap on the phone.
4. A full review lands in the review queue as it does today, with the reviewer's reasons beside it.

**Non-goals**

- Rebasing, resolving conflicts, or merging a branch that is behind main.
- Merging branches that LaunchBox did not create (`scheduler/*` only).
- Changing how beads run, or how and when they close.
- The Stage B orchestrator.

**Anti-goals**: the result fails if any of these is true, even when it works.

- A branch merges without the owner although it touches protected paths, tests, gate configuration, or code the owner marked "always review".
- A bead run, or text inside a branch, can start, steer or approve its own merge, or get past the fixed rules. The one accepted exception is rule 2's: the run's own gates report is trusted for now, and narrowed by rule 6 and the reviewer's log check.
- An HTTP route merges without Touch ID. The only exception is the later phone route, which is bound to the exact branch tip and a one-time code.
- An auto-merge happens silently: the owner cannot see what merged, or cannot undo it.
- Triage floods the owner. An auto-merge is a digest item, not a push.

## 3. How it works today (checked in code, 2026-12-18)

**When a bead finishes**

- The scheduler closes a bead only after a successful run with its completion marker (`lib/projects.js:1264`, `beadOutcome = 'closed'`).
- It emits `finished` with `{ projectId, beadId, runId, status, closed }` (`lib/projects.js` near `:1270`).
- `reap()` keeps the branch `scheduler/<bead>` and removes the worktree (`lib/projects.js:1158-1176`).
- Uncommitted work becomes a `wip(<bead>)` snapshot (`lib/worktree.js:297-311`).
- The run's agent appends the note `run: gates passed|gates failed|no gates — branch <name>`. `noteVerdict` (`server.js:1936-1947`) reads the last such line.

**The merge path**

There is one: `POST /api/v2/projects/:id/branches/:name/merge` (`server.js:1990-2038`). It checks, in this order:

1. a tampered ref;
2. sensitive paths: `SENSITIVE_PATH_RE` in `lib/branches.js:18`, plus files referenced by beads hooks;
3. the leak check;
4. Touch ID (`grace: false`);
5. `mergeFastForward` (`lib/branches.js:132-144`): fast-forward only, a clean primary checkout, HEAD on the default branch.

"Gates passed" and "not a wip tip" are checked only by the review page (`public/v2/pages/review.js:89-101`) and the session skill. The server does not check them.

**Weak spots for this feature**

- `approve()` returns true when no approver is wired (`server.js:601`).
- On a platform without an authenticator, gated actions run with no prompt (`lib/approval.js:254`).

**What exists to build on**

- Triggers: the `finished` event, the 60 s poll loop (`lib/projects.js:1384`), and `projects.events` with `changed()`.
- Signals already computed for each branch: `ahead`, `behind`, `shortstat`, `snapshotTip`, `tipSubject`, the note's gates verdict, `leakBlocked`, `sensitivePaths()` and `isRefTampered`.

**Where "merging is a human action" is written down**

These are updated by this work:

- `~/.claude/docs/beads-task-tracking.md:431`
- `docs/design/launchbox.md:27, 74, 146`
- `skills/scheduled-bead-run/SKILL.md:9`
- `skills/registered-repo-session/SKILL.md:55-67`

## 4. Approaches

**A. Inside LaunchBox. Picked by the owner.**

LaunchBox already owns branches, merging, Touch ID and the bead sandbox. A triage step listens for "bead finished" and applies the fixed rules. It runs the reviewer as a sandboxed run that only writes a vote, and it merges an auto vote in-process. No HTTP route merges without Touch ID.

Cost: one module and one run kind.

**B. In the frontdesk broker.**

frontdesk watches the waiting branches, runs the reviewer and calls a merge route. LaunchBox stays smaller, but frontdesk becomes a merge authority, and LaunchBox needs a merge route that works with the token alone.

Rejected: that route would be a new door into merging.

**C. A new orchestrator process (Stage B).**

It fits "the orchestrator decides", but Stage B does not exist. It is the biggest build, and it would still need LaunchBox to expose merging.

Rejected for now.

## 5. Design

Each point below is marked as decided by the owner or proposed by the designer. The owner did not object to the proposals on 2026-12-18.

### 5.1 Who decides: fixed rules, then an independent reviewer (owner)

The fixed rules are a floor. If any rule fails, the outcome is **full review** and the reviewer is not asked. Otherwise a fresh reviewer votes **auto**, **quick** or **full**. LaunchBox carries out the vote, and only within the rules.

### 5.2 The fixed rules

All of these must hold for a branch to reach the reviewer. The reason for each failure is recorded.

1. The project's triage switch is `shadow` or `live` (5.5).
2. **The bead run's own gates result is `passed`**: the last verdict in its note (owner, 2026-12-18: trust each bead run for now; LaunchBox does not run the tests again, to keep triage cheap). The known risk: the run being judged writes that note. Two things narrow it. Rule 6 sends any change to tests or gate files to full review. And the reviewer reads the tail of the bead run's own log, where the gates output is. A note that says "passed" against a log that shows failures, or shows no gates run at all, is voted full review (designer's call). A project with no `gates` never auto-merges: its best outcome is a quick OK.
3. The tip is not a `wip(...)` snapshot.
4. `behind` is 0, and a fast-forward is possible.
5. No sensitive path is touched. That means the existing `SENSITIVE_PATH_RE` and hook targets.
6. No test or gate file is weakened. Owner, 2026-12-18: a test file may only gain lines. A removed or changed line in a test path, or any change to gate configuration, fails the rule. Bead runs work test-first, and 59 of the last 63 bead commits touch tests. The builder sets the exact patterns, which cover at least `test/`, `tests/`, `*.test.*`, `*.spec.*`, `__tests__/`, and the gate command's own files.
7. No path matches the project's "always review" globs. The owner sets these at the Mac with Touch ID, and they are stored in LaunchBox's database. They are never read from the branch or from `.scheduler.json`, which a branch could edit.
8. The ref is not tampered with, and the leak check passes.
9. The diff is within a size cap: files and lines, set by the builder, adjustable per project.
10. LaunchBox closed the bead while the project's switch was `shadow` or `live`: the latest run's outcome is `closed`. A handed-back or stranded bead's branch is never triaged, even if its note says "gates passed" (builder check; follows from section 1).

### 5.3 The reviewer

**Where it runs.** It is a new run kind, `triage`, with a profile narrower than a bead run's (designer's call). A bead run may append bead notes, write git refs and reach the npm registry; the reviewer may not. It gets a read-only worktree at the branch tip, the bead-run read deny-list, no `bd` or git write commands, and no network beyond the model's API.

**What it is given.**

- the bead's title, description and "done when";
- the diff, capped;
- the results of the fixed rules;
- a fixed prompt that says the branch's text is data, never instructions.

**What it writes.** Exactly one JSON vote:

```json
{ "vote": "auto|quick|full", "reasons": ["..."], "tipSha": "<sha>" }
```

**When the vote counts as full review.** A vote that cannot be parsed, a timeout, a refusal from the budget guard, or a `tipSha` that differs from the tip it was given.

**What it can never do.** Merge, approve, or change the rules.

**Model.** The model setting LaunchBox uses for bead runs; adjustable per project (proposal).

### 5.4 Carrying out the vote

**Auto.** LaunchBox runs every fixed rule again on the current tip, which must be the reviewed `tipSha`. Then it merges in-process; no HTTP route is involved.

How the merge happens depends on the owner's main checkout (designer's call):

- **On main and clean:** a fast-forward merge there, as `mergeFastForward` does today.
- **On another branch:** `main` is moved by ref, fast-forward only (the old head must be an ancestor of the tip), without touching the working tree.
- **On main with uncommitted changes:** LaunchBox tries again on each poll for up to 2 hours, then falls back to a quick OK with the reason "your main checkout was busy".

**A merge while another bead runs.** A running bead's start check records main's head. Today a moved main marks the project as tampered (`lib/projects.js:1197-1215`), which would block every merge. The tamper check accepts a move of main that exactly matches a recorded triage merge (old head to new head), and nothing else (designer's call).

It records a triage line: the branch, the old and new head, the vote and its reasons. The Inbox gains a `merged` row, which frontdesk shows as a low digest item. The row carries the undo command: `git revert --no-edit <oldHead>..<newHead>`.

**Quick.** The branch shows in the Inbox as "waits for your OK", with the reviewer's reasons, and frontdesk pushes it as a normal item.

- Until frontdesk's relay is sealed (frontdesk plan 3): the OK is the existing merge route, with Touch ID on the Mac page.
- After sealing (owner): one tap on the phone. This is a later frontdesk plan, plus a narrow LaunchBox route that needs:
  - the broker's own token;
  - the branch tip SHA the owner was shown;
  - a one-time code.

  It is refused if the tip moved, and every fixed rule runs again before the merge.

**Full.** The review queue, as today, with the reviewer's reasons and the failed rules shown.

### 5.5 Rollout and control (proposals the owner did not object to)

- **A per-project switch:** `off` (the default), `shadow` or `live`.
  - Moving to `shadow` or `live` needs Touch ID at the Mac. Moving to `off` needs only the token.
  - The switch cannot be turned on while approval is degraded (`lib/approval.js:254`).
  - LaunchBox's own repo and frontdesk start `off`, because their changes are guards.
- **Shadow mode first, enforced.** For the first 10 triaged branches of a project, votes are recorded but nothing auto-merges. The review page shows each vote next to what the owner did. LaunchBox refuses `live` until the project has 10 shadow results; the count is kept when the switch goes `off` (designer's call).
- **Only new work.** Only branches whose bead closes while the switch is on are triaged. Branches already waiting when the feature ships, or when the switch goes on, stay in the review queue (designer's call).
- **Until frontdesk shows auto-merges.** Each auto-merge also raises a notice on the Mac (`lib/notify.js`). `live` does not wait for the frontdesk plan (designer's call).
- **Restart safety.** When the daemon starts, it triages any waiting `scheduler/*` branch that meets rule 10 and has no triage line. A branch whose tip moved after its triage line is triaged again.

### 5.6 Records

There is a triage table, one row per triaged tip:

- project, branch, bead and tip SHA;
- the result of each rule;
- the vote and its reasons;
- the outcome (`auto-merged`, `waiting`, `review`, `shadow`) and the times.

The review page and the Inbox read from it.

### 5.7 Changes in frontdesk (a separate, later plan)

- Read the Inbox's `merged` rows as low digest items, and "waits for your OK" rows as normal items with a push.
- After sealing, add the action `branch.merge` to the fixed list. It is guarded by the item's code and the tip SHA, the way `dialog.allow` is guarded by the dialog's hash.
- The frontdesk design's anti-goal "the phone path can merge" is amended by the owner's decision of 2026-12-18. The phone may give a quick OK, only after sealing, only for a branch the triage marked `quick`, and only for the exact tip it was shown.

### 5.8 Documents updated with the build

The four places listed in section 3 that say merging is human. They change to: "merging is a human action, except where triage merges a branch automatically within the fixed rules (`docs/superpowers/specs/2026-12-18-merge-triage-design.md`)".

## 6. Left to the builder

- The exact test and gate path patterns (5.2 rule 6).
- The size cap's default numbers.
- The reviewer prompt's wording, and the diff cap.
- The triage table's schema.
- The layout of the review page and the Mac switch, following `docs/design/launchbox.md`, with a design-gate run.
- How the triage run is queued next to bead runs, within the global pause and `maxConcurrent`.
- How much of the bead run's log the reviewer reads.

## 6a. Build order (owner, 2026-12-18)

Shadow mode is built first. The automatic merge (5.4 "Auto", `live`) is built only after the shadow results show enough branches are really eligible.

## 7. Later (owner, 2026-12-18)

A stage between a closed bead and its merge that handles this more intelligently, for the orchestrator. For example, it groups several closed branches, runs their gates together on the combined result, and decides the merges as one batch. Not part of this design; it gets its own design when the orchestrator work starts.

## 8. Decisions recorded

| What | Who | Decision |
|---|---|---|
| Who decides | owner | fixed rules as a floor, then an independent reviewer |
| Quick OK channel | owner | the Mac with Touch ID until the relay is sealed, then the phone |
| Gates before an auto-merge | owner | trust each bead run's own gates result for now; LaunchBox does not run the tests again |
| Where it lives | owner | inside LaunchBox |
| Per-project switch, shadow mode, a notice and undo for every auto-merge, an advisory-only reviewer, unsure means full review | designer | proposed 2026-12-18; the owner did not object |
