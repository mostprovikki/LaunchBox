# WIP

Work **in progress** only. Status lives in beads (`bd ready`, `bd list --status in_progress`).
This file holds the reasoning for something being worked on right now: what was tried,
measured, or found wrong, while the bead is still open.

When the bead closes, its evidence (tests, mutations, commit range, live check) goes in the
bead's close note, and its entry here is deleted. Finished history is in git
(`git log -p -- WIP.md` has everything before 2026-10-01). Cross-session lessons go to the
memory directory. Scheduled runs never append here; their record is the bead note.

## In progress

**claude-scheduler-6ei.18 (v3 in a real browser).** Work is merged (`edd1511`), evidence is on the bead.
Open only because the real Touch ID prompt was never seen from v3: the sandbox used a stub. To
close it: after the next start, do one Touch ID action from `/v3`, note what the prompt said.
Merged after it: approve before live (`a3e204d`), the sessions dashboard (`e49fe0f`), dark greys
(`499744e`, colours not yet looked at in a browser by the session that wrote this).
Then `.19` (the owner uses v3 for a morning), `.20` (v3 at `/`), `.21` (v2 goes).

**claude-scheduler-tlh (flaky sessions test).** Fixed; the cause was a leaked 8 s poll. Open only for
its proof: 20 full `npm test` runs in a row under load. Do not start that without the owner's yes.
The capped, twice-reviewed runner is kept outside the repo; its path is in the bead's notes.
