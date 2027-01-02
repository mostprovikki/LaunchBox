# LaunchBox — design identity

Status: **agreed 2026-09-26**. Owner: vigneshwar.mk. Suite grammar: none —
LaunchBox is standalone; `system_migration/docs/design/suite.md` is the media-apps suite and
does not apply here.
The UI is v3 (`public/v3`, at `/` since 2026-12-30; spec: `docs/design/v3/README.md`). v2 stays at
`/v2` for a while, frozen: only faults are fixed there.
Every UI change cites a section of this file (design-gate) or proposes a change to it
(§9 changelog). Revise it; do not work around it.

## 1. Users and modes

| Mode | Who | When | Device / hands | Patience |
|---|---|---|---|---|
| Morning review | owner | once a day, after unattended runs | laptop, trackpad | 5–15 min, focused |
| Glance check | owner | many times a day | laptop, trackpad | seconds |
| Planning / queuing | owner | a few times a week | laptop, trackpad | minutes, deliberate |

Only the owner ever sees a screen. Mouse-first: every job has a click path; keys are a bonus.

**Primary mode:** morning review. When modes conflict, it wins. LaunchBox is worth having
when unattended work lands safely, so reviewing what came back is the payoff.

### Ranked jobs (morning review)

| # | When… | I want… | so I can… | Reach | Surface |
|---|---|---|---|---|---|
| 1 | I sit down | to see whether anything needs me | decide to review now or later | zero clicks | Today |
| 2 | a bead finished on a branch | merge or discard it | land work on main | one click, then Touch ID | Today |
| 3 | a run was handed back | see its reason, then answer, read the log or hold it | fix the bead, or take it myself | one click (open the row) | Today |
| 4 | a run failed | the log at the failure point | understand why | one click from Today or Runs | Runs |
| 5 | I plan today | see headroom and overnight spend | decide whether to burst | zero clicks | Today |

Jobs of other modes:
- Glance check: jobs 1 and 5 (Today, zero clicks). The Mac is slow: see which session uses it and why, and
  ask it to slow down (Mac, one click; the side bar says *busy*; added 2026-12-30, bead b81).
  Agents work side by side: see which one has which bead (Projects, one click) and what they told each
  other (Mac, one click), without opening their tabs (added 2027-01-02, bead a4v.5.5).
- Planning: activate a project, burst a project's ready beads. Burst is one click from both the
  Projects list row and the Project page. Activation stays on the Project page.
  See which cron job eats headroom, to retune it: token totals (last 7 days) as meta text on
  each Jobs row (added 2026-10-03, bead 5v2.3).
- Planning also holds a project for now (often from the phone, through frontdesk) without
  re-activation, and lifts the hold at the Mac: *Hold* in the Project page's ⋯ menu; while held,
  a strip "On hold since … · Lift hold" (added 2026-12-18, bead 6b7.6).
- Planning also turns on merge triage for a project (shadow: votes are recorded, nothing merges) and judges its votes against what the owner did: Project → collapsed *Merge triage*; Review → collapsed *Shadow votes* (added 2026-12-18, bead gjn.8).
- Planning also tunes budgets from usage history: Settings → *Usage monitor* (history strip +
  Refresh now), the nav tier of §4.

## 2. Surfaces and archetypes

| Surface | Archetype | Top job | Opens from | Leaves to |
|---|---|---|---|---|
| Today | Monitor + Workbench | jobs 1, 2, 3, 5 | app open, side bar | Runs (a count, a run), Projects |
| Runs | Browser → Workbench | job 4: find a run → read why | side bar, Today | the list (back) |
| Jobs | Admin | create/edit a cron job | side bar | Runs |
| Projects | Browser → Workbench | ready beads, who has taken one, burst, activate/pause, hold, graph | side bar | Runs |
| Sessions | Browser | find and resume a past session | side bar | Dashboard (a frame) |
| Mac | Monitor | who uses the Mac now, and why; ask a heavy session to slow down; what agents told each other | side bar | — |
| Settings | Admin | budgets, pause, limits, usage history | side bar | — |
| Dialogs: burst, week, add a project | Guided flow | plan a budget burst | Projects, Jobs, search box | the page it opened from |
| Search box | Search | go to a page, or do a thing by name | every page | — |

Lists and details share a page: list left, the open item right; one column under 940 px. v2's
Overview, Inbox and Review are Today; its Project and Graph are in Projects. Old addresses lead there.

## 3. Frequency and session shape

- **Morning review:** opens on Today. The headline says whether anything needs you. Work down
  the list until it is empty. Done = "Nothing needs you".
- **Glance check:** the headline of Today. Done = "Nothing needs you", or you know what does.
- **Planning:** Projects → Project → burst or activate. Done = the burst is scheduled.

## 4. Reach tiers

| Tier | Rule | Contents |
|---|---|---|
| Zero clicks | the page is the answer | Today: the headline, the two cards, the budget dial, what runs now, the rows that need you |
| One click | visible at rest, or in the one open row | who uses the Mac, and *Ask to slow down* on a heavy session; merge/discard (then Touch ID; discard takes two taps); answer, run again, log or hold on a handed-back row; burst on a project |
| Two clicks | behind a selection or dialog | see changes; hold or triage on a project; the sessions dashboard |
| Side bar / search | everything else | Runs, Jobs, Projects, Sessions, Mac, Settings, usage history |

## 5. Density and action stance

- **Today:** the headline is a sentence ("Three things need you"). Under it two cards, *since you
  last looked* and *the next 10 hours*, painted with the sky of the hour. Then the rows that need
  you: **one row open at a time, every action inside it**, nothing per row at rest. Budget dial, what runs now
  and the week's spend stand beside. A day on which nothing ran still answers.
- **A fault is a bar** over the page, apricot and never red, with one fix.
- **Runs, Jobs, Projects, Sessions:** a list and one open item. One primary action per item;
  the rest is quiet or in its menu. Counts only where they filter.
- **Project:** *Burst* primary, one state control (activate/pause), a held project says so in a strip.
- **Mac:** a list, heaviest first, and no action at rest: *Ask to slow down* stands only on a session that has
  been heavy for a minute. A session that uses almost nothing is only counted.
- **Admin surfaces:** one Save per section; destructive edits confirm.
- What each row offers, in every state: `docs/design/v3/README.md`, section 2. The v2 density rules are in
  git (`git log -p -- docs/design/launchbox.md`).

## 6. Vocabulary

| Term | Means | Never called |
|---|---|---|
| bead | a unit of work in a repo's beads graph | task, ticket, issue |
| run | one scheduler execution of a bead or job | job (for bead runs), task |
| job | a cron entry (shell or Claude) the owner defined | run, schedule |
| handed back | a run ended without the completion marker; bead is open again | failed (unless it failed), rejected |
| waiting to merge | a finished bead's `scheduler/*` branch not yet on main | pending, PR |
| headroom | account usage left before the guard stops runs | quota, credits |
| burst | a budgeted batch run over a project's ready beads | batch, sprint |
| activate | the owner's click that lets a project run unattended | enable, approve |
| triage | LaunchBox's judgement of a finished branch: ten fixed rules, then a reviewer's vote | approval, code review |
| vote | the reviewer's answer: auto, quick or full | verdict (that word is the gates note's), approval |
| heavy | a session that has used 15% of the Mac or more for a minute | hot, noisy |
| note | what an agent says about its heavy work: what, and until when | notice, status, alert |
| taken | a bead that a session works on now, with the name of its agent and tab | claimed, assigned, locked |
| shadow | triage is on but only records votes; nothing merges | dry run, preview |

**Bead ids:** where the project is already on screen, show the short id (`85ht.1`, not
`system_migration-85ht.1`), in mono, before the title — it is how sessions and searches name a
bead. Bead type (task / bug / feature) is neutral grey text; red and yellow stay reserved for run
state and priority.

**One number, one place:** the needs-me count is Today's headline and the count at the top of every
page (the same number). Headroom lives on Today.

## 7. Refused, and removed

**Refused** (do not propose):
- Activation by an agent — only a human click activates a project; that airlock is the safety model.
- Remote or multi-user access — local-only, single owner.
- Editing beads in the UI — `bd` is the source of truth; the UI reads and acts on beads, it
  does not author them.

**Not yet:** auto-merge (merge still needs the owner + Touch ID).

**Removed, restore if missed:**

| Date | Element | Was on | Why cut | Restore if… |
|---|---|---|---|---|
| 2026-09-26 | Sessions in main nav | appbar | not in the top jobs of any mode | you open Sessions weekly |
| 2026-09-26 | Usage history charts at rest | Overview | no decision depends on history at a glance | you tune budgets from history |
| 2026-09-26 | Poll now, Pause/Resume, delete on each row | Projects | not the row's job; §5 allows one action per row (Burst) | you pause projects often from the list |
| 2026-09-26 | Register form + Discover button at rest | Projects | rare setup job; behind "Add a project…" footer link | you add projects weekly |
| 2026-09-26 | "An active project lets LaunchBox…" explainer | Projects | the Touch ID prompt already explains activation at the moment it matters | a new user is confused |
| 2026-09-26 | Filter box | Projects | 6 rows; filtering has no job at this size | more than ~15 projects |
| 2026-09-26 | Per-row "schedule is paused (soft)" line | Projects | the appbar banner already says it (one fact, one place) | — |
| 2026-09-26 | "Would contribute nothing yet" banner | Projects | restates "0 ready"; problem line kept for real faults only | — |
| 2026-09-26 | active/paused chip on each row | Projects | the Active / Paused group headings already say it | — |
| 2026-09-26 | Needs-attention list | Overview | a list at rest; the needs-you card + Inbox carry it | you triage from Overview, not Inbox |
| 2026-09-26 | Next 24 hours card | Overview | no morning-review decision; lives on Jobs | you check upcoming fires daily |
| 2026-09-26 | Running-now card with stop/kill | Overview | actions on a Monitor; controls live on Runs | you stop runs often from Overview |
| 2026-09-26 | Automation (projects) card | Overview | duplicates Projects | — |
| 2026-09-26 | Three headroom meters + refresh buttons | Overview | one headroom fact is enough at a glance; detail in Settings | you tune reserves daily — meters restored 2026-10-02 inside the Headroom card (bead 5v2.1, §9); refresh buttons stay cut |
| 2026-09-26 | Auto label, Last poll, Leases held, Min headroom facts | Project | no decision at a glance; auto label + timeout live in the collapsed config line | you change config often |
| 2026-09-26 | Review queue + Poll now + Remove as header buttons | Project | not the page's job at rest; ⋯ menu, with Poll now / graph shortcuts in place | — |

## 8. Reference apps

| App | Steal | Avoid |
|---|---|---|
| GitHub Actions | run list with status marks; click into the log at the failing step | — |
| Linear | calm, dense triage list with a detail pane; keys optional | — |
| Status pages | few facts, big type, freshness stamp | — |
| Grafana | — | panels of charts nobody acts on |
| Jenkins | — | every setting and action visible at once |
| Jira | — | heavy forms, fields everywhere |

## 9. Visual system, and changelog

Stylesheet `public/v3/assets/v3.css`, a copy of `docs/design/v3/v3.css`; light default, dark on
neutral dark greys; local fonts (Bricolage Grotesque, Instrument Sans, IBM Plex Mono). The owner chose
the Morning look on 2026-12-26. v2 keeps `public/v2/assets/`.

v2 mockups (Option 2 chosen in each): `docs/design/mockups/inbox-flavours.html`, `projects-flavours.html`, `overview-flavours.html`, `project-flavours.html`.

| Date | Change | Proposed by | Reason |
|---|---|---|---|
| 2026-09-26 | initial | interview + Inbox mockups (Option 2, triage split, chosen) | |
| 2026-09-26 | handed-back actions are *Log* and *Hold*; *Re-queue* removed | agent, from `lib/projects.js` `handBack`; owner agreed | a handed-back bead is already open and back in `bd ready`, so the scheduler retries it on its own and "Re-queue" would be a no-op. *Hold* stops the retries (defer, or take the bead yourself). |
| 2026-09-26 | marked agreed | owner | smoke test was the Projects design-gate + mockup (Option 2 chosen, cuts in §7), not a full `ux-expert-review` run; no identity changes raised |
| 2026-09-26 | Overview: needs-you hero + spend card with per-project share bar | owner, via Overview mockup | owner wants to see which project consumed the most, by what margin, at a glance; replaces "overnight spend" as a single number |
| 2026-09-26 | Project page: Poll now and graph get in-place shortcuts besides the ⋯ menu; short bead ids everywhere the project is in context | owner, via Project mockup | owner refers to beads by short id; poll/graph are wanted next to what they act on |
| 2026-10-02 | Overview: Running now moves beside the needs-you hero; Headroom card gets Week / 5-hour (+ tighter model) meters when Settings → *Overview headroom* is Meters; that setting (was the dead "Show usage as") now offers Meters / Numbers only, a stored `off` reads as Numbers only | owner, via `overview-meters.html` + design-gate on bead 5v2.1 (decisions 1A, 2, 3) | the setting changed nothing in `/v2`; owner chose to wire it rather than remove it. Usage history charts stay cut (§7) |
| 2026-10-03 | Appbar wraps to two rows below its natural width (~1300px): brand + nav, then usage chips, running, keep-awake, pause, theme. Nothing hidden or demoted | owner, via ASCII preview on bead 5v2.4 (over collapse-to-menu and tightest-chip-only) | appbar overflowed at 1024 and 760; collapsing pause into a menu would move it to two clicks (§4) |
| 2026-10-03 | Usage history + Refresh now live in Settings → Usage monitor, not a nav page | owner, design-gate on bead 5v2.2 | §4 puts usage history in the nav tier; no new nav link while the appbar is tight. Overview stays history-free (§7) |
| 2026-10-03 | New planning job: which cron job eats headroom → per-job tokens (last 7 days) on Jobs rows | owner, design-gate on bead 5v2.3 | no ranked job covered it; Jobs is where a job is retuned or disabled, and comparing needs the list |
| 2026-12-18 | New planning job: hold a project for now, lift it at the Mac. Project page: ⋯ *Hold*, ⋯ check item *Phone may lift a hold*, and a strip "On hold since … · Lift hold" only while held. Projects row: "on hold since …" in the meta line | owner, design-gate on bead 6b7.6 (D1, Q2–Q4 all (a)) | gate: `job:` none ranked → new planning job (owner); `surface:` Project / Workbench, Projects / Browser; `reach:` Hold two clicks (⋯), Lift hold one click in the strip; `screen:` net 0 at rest when not held, +1 strip and +1 meta phrase when held; `rule:` leans on §5 (one state control; rare actions in ⋯; strips only when they have something to say). The phone (frontdesk) holds and, with the switch on, lifts; with it off, lifting needs the Mac and Touch ID |
| 2026-12-18 | Toasts move from the bottom-right corner to the top center, 8 px below the app bar; duration unchanged | owner, after the hold sitting (claude-scheduler-e89) | approval and denial toasts in the bottom-right were easy to miss in dark mode; at the top they sit where the eye already is, under the chips. Applies to every toast (`public/v2/ui.js` `toast()`), not only actionable ones: one place for one kind of message |
| 2026-12-18 | Merge triage, phase 1 (shadow). Project: collapsed *Merge triage* section (Off / Shadow, shadow count, rules behind one Save). Review: one triage line per triaged row with a *Triage reasons* disclosure; collapsed *Shadow votes* at the foot. Inbox: the triage line in a selected branch's detail. Runs: trigger label "merge triage". The Inbox "Merged automatically" group waits for phase 2 | owner-approved merge-triage design (2026-12-18); design-gate on bead gjn.8 | gate: job: none ranked for the switch and the shadow table -> new planning job; job 2 for the row line. reach: planning tier, two clicks, both collapsed. screen: +1 summary line on Project, +1 meta line per triaged Review row, +1 summary line on Review when history exists, 0 actions at rest. rule: leans on §5 (one state control; collapsed config; no list at rest; actions only for the selected item) and §7 (auto-merge still "not yet") |
| 2026-12-27 | **v3 proposed** (`docs/design/v3/`, two-cards Morning look; the owner chose the direction on 2026-12-26). Today replaces Overview and Inbox: jobs 1, 2, 3 and 5 on one page, merge at one click plus Touch ID instead of two. Light becomes the default. Review and the run drawer fold into Today and Runs. Sessions returns to the side bar. Two bends of §7 that need the owner's own yes: writing an answer onto a handed-back bead, and marking a bead for LaunchBox. §2, §4 and §5 are rewritten when `/` switches to v3, not before | owner (direction), agent (details) | reviewing in one place; the owner asked for an answer first page that still works on a day when nothing ran |
| 2026-12-28 | New bar under the app bar: "No bead can start. LaunchBox's own limits changed since you approved them: …" with one button, *Approve*, then Touch ID. Only while the seal does not match; it goes before the pause bar | owner approved the plan on claude-scheduler-2g5 | gate: `job:` serves job 1 (whether anything needs me), as a fault bar like the two existing ones; `surface:` app bar slot, no new element at rest; `reach:` zero clicks, matches; `screen:` +1 bar only in that state; `rule:` leans on §5 "a daemon fault is a banner with one fix". Apricot, not red: nothing failed, something waits |
| 2026-12-29 | The limits bar loses its *Approve* button and says to restart LaunchBox in its terminal. A branch that changes LaunchBox's own pages or code is *Look closer*, never *Ready to merge*, with the reason first | owner, on claude-scheduler-wuu: a changed page could mislead, so approval needs reading, a typed sentence and Touch ID | gate: `job:` serves job 1; `surface:` app bar slot and a Today row, no new element; `screen:` removes one button, adds one reason line; approval moves out of the page because a changed page cannot vouch for itself |
| 2026-12-29 | Sessions: one quiet link *Dashboard* in the list head opens the separate Claude sessions dashboard in a frame. No side bar entry | owner: search every past prompt and resume from LaunchBox; in a remote corner, as a frame, with its own look | gate: `job:` find and resume a past session (demoted, weekly); `reach:` two clicks; `screen:` +1 link; not a second search of the same thing: the list looks at names and first messages, the dashboard at every prompt |
| 2026-12-30 | **v3 is the page at `/`.** §1 (reach), §2, §3, §4, §5 and §9 describe v3. v2 stays at `/v2`, frozen, until the owner says it can go (about 2027-01-06) | owner, after using v3: "It's good" | one UI to keep good; v2 is the way back for now, and git after that |
| 2026-12-30 | **New page Mac**, seventh in the side bar: each session with its share of the CPU, memory and main program; the note its agent left; *heavy for 12 min*; *Ask to slow down*. The side bar says *busy* only while the Mac is | owner, with up to 13 sessions open: one place to see who takes the CPU (bead b81) | gate: `job:` new glance job (owner); `surface:` Mac / Monitor, 0 actions at rest; `reach:` one click, and zero to know that it is busy; `screen:` +1 page, +1 link; `rule:` leans on §5 (an action only where there is something to do), bends §2 and §4 (a seventh page). Not on Today: Today answers "what needs me", and a slow Mac is not a thing LaunchBox waits for |
| 2027-01-02 | Projects: a group *Taken*, each bead with the agent and tab that has it. Mac: *What agents told each other* at the foot, newest five first. Both are read only, and are there only when there is something to show | owner asked for it in bead a4v.5.5; the place is the agent's proposal | gate: `job:` new glance job; `surface:` Projects / Workbench, Mac / Monitor, 0 actions; `reach:` one click; `screen:` 0 at rest; `rule:` leans on §5 and §7 (the page does not edit beads). Not on Today: neither needs the owner |
