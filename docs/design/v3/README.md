# LaunchBox v3 and the matching Front Desk phone page

Status: **built, and the page at `/` since 2026-12-30** (`public/v3`). v2 stays at `/v2` for a while.
This folder is the mock and the spec; nothing here is served by the daemon. Every name and number in the mock is made up.

| File | What it is |
|---|---|
| `index.html` + `mock.js` | The LaunchBox pages. 15 states in the bar at the top. `#today&state=busy&dark` opens one |
| `v3.css`, `fonts/` | The real stylesheet and fonts. The build copies them as they are |
| `phone.html` + `phone.js` | Front Desk's phone page: four pages, four other screen sizes, 17 states, light and dark. `#main&sessions-tab` opens one state on one page, full size |
| `phone.css` | Part 1: new values for tokens in Front Desk's `relay/web/system.css`. Part 2: page rules. Part 3: the four pages and wide screens |
| `phone-base.css` | A copy of Front Desk's `system.css` at commit `e2074e0`, only for the mock |

Where the mock and this file disagree, this file wins. Where either disagrees with what the
server can do, the server wins: leave the element out and say so in the bead note.

## 1. The idea

- **The page opens with the answer.** The headline of Today is a sentence: "Three things need you".
- **Two cards under it**: what happened since you last looked, and what starts next. Each card is
  painted with the colour of the sky at that hour (`paint()` in `mock.js`, `--sky-0..5`).
  The text on it always has a contrast of 5 or more.
- **One list of things that need you**, one row open at a time, every action inside the row.
- **Morning colours**: warm paper, navy ink, one blue for "act". Red is only for text that says
  failure. An alert bar is apricot (`--alert`), never red. A hover is `--hov`, never grey or blue.
- Light is the default. Dark is a night version of the same colours.
- Fonts are local files. The page asks no other host for anything.

## 2. LaunchBox pages

Shell: side bar (icons only under 940 px), search box, count of things that need you, the state
button (pause menu), the stripe of the day's sky. Under 940 px the list and the detail are one
column; the detail has a back link.

| Page | Route | Data |
|---|---|---|
| Today | `#today` (default; `#overview` and `#inbox` lead here) | `GET /api/v2/today` (new), `GET /api/v2/overview` for the budget, running and spend |
| Runs | `#runs`, `#runs/<runId>` | `GET /api/runs`, `/api/runs/:id/log`; stop, kill, resume in Terminal |
| Jobs | `#jobs`, `#jobs/<id>`, `#jobs/new` | `/api/jobs`, `/api/schedule/preview`, `/api/jobs/tokens` |
| Projects | `#projects`, `#projects/<id>` | `/api/projects`, `/:id/ready`, `/api/v2/projects/:id/{hold,triage,graph}` |
| Sessions | `#sessions`, `#sessions/<id>` | `/api/sessions` and its children |
| Mac | `#mac` | `/api/v2/mac` and its children |
| Settings | `#settings` | `/api/settings`, `/api/usage`, `/api/usage/history`, `/api/awake`, cleanup, uninstall |

Old addresses keep working: `#review/<id>` opens Today, `#project/<id>` opens Projects,
`#session/<id>` opens Sessions.

### Today: what each row is, and what it offers

| Row | When | Actions |
|---|---|---|
| Ready to merge | gates passed, not behind, not a rescued tip | Merge into main (Touch ID), See changes, Open the log, Discard (two taps, Touch ID) |
| Look closer | merge triage says it needs the owner | the same, with the reasons above the buttons |
| Behind main | `behind > 0` | Copy the command, Open the log, Discard |
| Checks failed / No checks | the note says so | See changes, Open the log, Discard |
| Unfinished work | rescued tip (`wip(`) | the same |
| Handed back | the bead is open and the poller retries it by itself | answer box, Run again, Open the log, Hold for a week |
| Waits for you | the retry cap is reached, or nothing picks the bead up | the same |
| Stuck | claimed by LaunchBox, no run, no lease | Make it ready again |
| Failed / Timed out | a job's last run failed, not dismissed | Run again, Open the log, Dismiss |
| Project error | the project's state is `error` | Open the project |

Order: waits for you, stuck, project error, ready to merge, look closer, failed, handed back,
then the ones that cannot be merged yet. The oldest comes first inside each group.

A refused merge keeps its row and says why in the row: unsaved changes in the folder, main moved,
files that run code on this Mac, the leak check, protected refs moved. A merge makes the other
branches of the same project fall behind; their rows change at once.

### Edge cases the mock covers

- **Nothing**: nothing needs you; nothing ran; no job is on and no bead is marked; no project yet.
- **A lot**: 44 runs of which one bead ran 33 times (count beads, not runs, and say "33 tries");
  22 finished beads; 14 rows of every kind; a title that is far too long; a log of many lines.
- **Budget**: free, used up to the reserve (starts wait until the reset), unknown, warning.
- **Pause**: until a time, until you resume, finish the step, stop at once.
- **Faults**: LaunchBox not answering (the last answer stays, buttons are off), signed out, one
  project that cannot be read, Claude or `bd` that does not start, a session folder that is gone.
- **Touch ID**: cancelled, no answer, allowed. While it waits the button says so.
- **Loading**: shapes in the place of the text. Nothing jumps when it arrives.
- **Forms**: each wrong field says what to do; the top says how many; unsaved settings show a bar.
- **Time**: today, yesterday, a weekday, then a date. A run says how long it has taken, never how
  long is left: LaunchBox does not know that.

### What the server must learn

1. `GET /api/v2/today`: since the last visit (counts of beads by their latest outcome), next
   starts, and the rows above in order.
2. Dismiss a failed run.
3. Read a branch's diff, capped.
4. **Answer a handed-back bead**: append the answer to its notes, then retry. Needs the owner's OK.
5. **Give a bead to LaunchBox, or take it back**: add or remove the auto label. Needs the owner's OK.
6. Make a stuck bead ready again.

4 and 5 bend `docs/design/launchbox.md` §7 ("Editing beads in the UI" is refused). Without 4 the
answer box is left out and "Run again" stays. Without 5 the bead lists are read only.

### Not in v3

- "Update this branch and check it again" for a branch that is behind main. Today that is a
  command to copy. Doing it from the page means a rebase, a new test run and a new verdict.
- Merging several branches at once.
- A forecast of when a run ends.

## 3. Front Desk's phone page

The phone shows the same day with the same colours, and only what its snapshot holds: no next
start, no history, no reset times. It keeps its own fonts (the phone's), its name, its bell and
what each section says.

| Change | Why |
|---|---|
| The headline is the count, in words | the first look answers "does anything need me" |
| Two cards: working now, Claude used | the same shape as Today |
| Four pages with a bar at the bottom | the page was 3.7 screens long |
| Things that need you: one open, the rest one line | all of them fit on the first screen; a push opens its own |
| The dialog text is shown whole; a line of dashes is a thin line | option 3 was cut off, and the dashes took two rows |
| A quiet state is a ring | the dashed dot could hardly be seen |
| No reply form when every session is busy | it was a form that could not be used |
| An alert is apricot with dark text | the same alert as LaunchBox |

### Four pages and a bar at the bottom (the owner picked this on 2026-12-27)

The page was 3.7 phone screens long. Now the things that need you come first, and all of them fit
on the first screen of a 390 px phone. The other choices (one folded page, one item at a time, a
side menu) are in the history of this folder, commit `a0bf56f`.

| Page | Holds, in this order |
|---|---|
| Needs you | headline, the list, the two cards, Good to know, Answered |
| Sessions | the sessions, Say something to a session |
| Projects | the projects, Finished, to merge at the Mac |
| Settings | Pushes, This phone |

- The bar is always in view. The count sits on Needs you. A dot marks Projects with an error, and
  Settings while pushes are off. "Pushes are off" also stands under the headline, with Resume.
- The page opens on Needs you. A push opens its own item there, from any page.
- No bar while pairing, loading or in the browser.
- After an answer the next item opens by itself, but only when the laptop says the answer is done,
  and never while a reply is being written. Its buttons wait one second, so a second tap cannot
  answer it by accident.
- Allow and Deny stay under the question, not in a fixed bar: the whole question is passed first.

### Screen sizes

| Width | Layout |
|---|---|
| under 640 px | one column, the bar at the bottom |
| 640 px and more (phone on its side, tablet) | pages as icons at the left edge; the list and the open item side by side |
| the same, under 480 px high | thinner top bar and smaller headline |
| 1000 px and more | the pages show their names and what they hold |

The mock uses container queries on `.dev` because it shows many screens at once. The page itself
has one screen: write the same rules as `@media`, let the document scroll, and hide the bottom bar
while the keyboard is open. Keep the `env(safe-area-inset-*)` paddings: a phone on its side has its
camera at the left or right.

Rules that stay: every element id, one primary button in a card, buttons of 44 px or more, font
sizes from the closed list, no hex colour outside `system.css`, no request to another host, a
sent reply closes the keyboard and shows its note, "Hold: only the Mac can lift it" needs a
second tap. `scripts/ui-check.mjs` reads texts and ids: a bead that changes one changes the check
in the same commit.

A new page file must be added to `deploy/page.sh` and its test. The owner uploads the page by
hand, so the whole restyle is one upload.

## 4. How it was checked

15 states × 6 pages × 2 themes at 1440, 1000, 760 and 1720 px: contrast 4.5 or more, nothing
outside the page, no text cut. 928 clicks: no error. Phone page: 17 states × 2 themes at 320×568, 390×780, 667×375, 844×390, 820×1180 and 1180×820, every page opened and every
button clicked: contrast, sideways scroll, button height of 44 or more, cut text, double ids, one
primary button in a card. The check was seen to fail on a broken page. Chrome only; not on a real
phone yet.
