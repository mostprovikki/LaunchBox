---
name: design-gate
description: The UI placement gate. Use before any change that adds, removes, moves or relabels anything a person sees -- a control, a chip, a count, a tab, copy, a mockup edit, a "small" fix -- and before answering "where should this go". Run it before the code.
---

# Design gate

## Overview

Five lines, written into the ticket before the change, that tie the change to the app's
design identity (its file: where the repo's docs layout puts it; default `docs/design/<app>.md`). The gate exists because features arrive one at a
time and each one "just needs one more control"; the identity is the budget that says no.

Scope: only what a user sees on screen. `superpowers:brainstorming` is the general-purpose
design step (what to build, requirements, approach); this gate is narrower and decides whether
and where the result appears in the UI. When both fire, brainstorm first, then write the gate
note before any code or mockup. Before the ticket is done, run `ui-verify` scoped to the note's
surface (the repo's `AGENTS.md` says when).

**No identity doc -> stop.** Say: "<app> has no identity file; run
`product-design-identity` first." Do not proceed with a provisional guess, do not do the
change "and note it", do not offer "sign-off to skip it just this once". Only an owner who
says, unprompted and in their own words, to proceed without one gets that -- and the note's
first line then reads `identity: waived by owner`. When the identity's Status is `placeholder`,
the note's first line reads `identity: placeholder` and the gate proceeds, recording the job it
assumed on the `job:` line; the note is revisited when the identity is written. Either way, read
the suite grammar the identity names (`docs/design/suite.md`): a frame the owner settled there
binds the surface even when the app's own identity is a placeholder, and the `rule:` line cites it.

**Before the note, look for the control that already does this job.** Grep the app for the
same concept -- alive, dead (renders, backend never writes the field), or inverted ("Include
already converted" is "Skip already encoded" with the default flipped). A second control for
one job is the most common thing this gate catches, and the note's `screen:` line must name
the existing one.

## The note

Write into the ticket (`docs/agents/issue-tracker.md` says where tickets live), or into the reply if there is no ticket:

```
design-gate {app}/{surface}
job:     {ranked job #N from the identity, or "no ranked job" -> stop}
surface: {surface} / {archetype} / at-rest budget {N actions}, currently {M}
reach:   {one key | one click | two clicks | search} -- matches tier of job #N: {yes/no}
screen:  adds {...} / removes {...} / moves {...} (net elements at rest: {+/-})
rule:    leans on section {n} {quote} | bends section {n} -> proposal filed in section 9
```

Then act on what the note says:

| Note says | Do |
|---|---|
| no ranked job | Do not add UI. Say which job it would need to be, and at what rank, for it to earn a place. |
| reach above the job's tier | Place it at the job's tier (two clicks, a menu, `/` search), not beside the primary action. |
| at-rest budget exceeded | Something leaves. Name it, cut it, log it in section 7. Never "fit it in". |
| adds a count | Which decision does it drive? None -> no count. Same number already on screen -> no count. |
| bends a rule | File the proposal in section 9 changelog and ask the owner; do not bend silently. |

A mockup is produced only when the note's `screen:` line changes the surface's hierarchy
(a new row, a moved primary action, a new tier). A chip is not a hierarchy change; a second
toolbar row is.

## Rationalisations -- all of them mean "write the note first"

| Excuse | Reality |
|---|---|
| "It's one chip, same pattern as the others" | The others were added the same way. Pattern is not a job. |
| "The owner asked for it, so it's ranked" | The owner asked for the job. The placement is the gate's. |
| "Reuses the existing machinery" | Machinery decides cost, not placement. |
| "I'll add it and we can tidy the toolbar later" | Later is the 24 Sep header. |
| "Chip or toggle -- I'll ask" / "OK with two clicks instead of one?" | Ask rank and tier. The identity answers placement; do not hand it back to the owner as a preference. |
| "Too small for a note" | Five lines. Smaller than the diff. |

## Common mistakes

- Writing the note after the code, as a justification.
- Filling `job:` with what the element *shows* instead of what the person is *doing*.
- Counting the budget only for the new element and not for what is already there.
