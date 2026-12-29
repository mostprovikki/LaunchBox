// lib/today.js — the rules of the v3 Today page (claude-scheduler-6ei.2), served
// by GET /api/v2/today. Pure functions: the route reads, these decide. Only the
// two that keep a dismissed failure touch the database.
// Spec: docs/design/v3/README.md section 2. What is waiting and what is handed
// back is NOT decided here: that is lib/inbox.js, whose answer comes in.
import { getSetting, setSetting } from './db.js';
import { previewSchedule, hasAfterReset } from './validate.js';

const NEXT24H_HORIZON_MS = 24 * 3600_000;
export const DEFAULT_SINCE_MS = 10 * 3600_000; // the window before any second visit

const isBead = (job) => !!job?.params?._beadId;
// A merge-triage reviewer run is LaunchBox's own work, not the owner's.
const isTriage = (job) => job?.params?._kind === 'triage';
const byTime = (a, b) => Date.parse(a) - Date.parse(b);

// ---- next 24 hours (GET /api/v2/overview and /today) ------------------------
// Fire times computed exclusively through previewSchedule (lib/validate.js)
// — the scheduler's own parser — so this can never drift from what actually
// fires (the "preview said 11:50, fired 11:47" bug the plan calls out).
// `budgetFor(job)` is the guard's live answer: {blocked, budget: its structured
// reason or null}.
export function next24hOf({ jobs, windows, pauseMode, budgetFor, nowIso, nowMs }) {
  const fires = [];
  const beyond = [];
  let disabledNeverFireCount = 0;
  const pauseBlocking = pauseMode !== 'off';
  for (const job of jobs) {
    if (!job.enabled) { disabledNeverFireCount++; continue; }
    let preview;
    try {
      preview = previewSchedule(job.schedule, 1, { windows, jobId: job.id });
    } catch {
      continue; // a schedule that no longer validates — surfaced on the Jobs tab, not here
    }
    const at = preview.next[0] ?? null;
    if (!at && !preview.unknown) continue; // nothing left to fire (e.g. a spent once-entry)
    const { blocked: budgetBlocked, budget } = budgetFor(job);
    const entry = {
      jobId: job.id, jobName: job.name, type: job.type,
      schedule: job.schedule,
      at, unknown: preview.unknown && !at,
      anchoredToReset: hasAfterReset(job.schedule),
      // Per-fire admission (REVIEW.md #1): the UI must never guess this —
      // `pause.blocksSchedule()`-equivalent and the budget guard's own
      // `explain(job)` are both reused verbatim, not re-implemented.
      admitted: !pauseBlocking && !budgetBlocked,
      blockedBy: {
        pause: pauseBlocking ? { mode: pauseMode } : null,
        // Live path: the guard's own structured reason, read as data. Never
        // decodeReason() here — that parses prose, and this reason has never
        // been prose by the time it reaches us.
        budget,
      },
    };
    if (at && new Date(at).getTime() - nowMs <= NEXT24H_HORIZON_MS) fires.push(entry);
    else if (at) beyond.push(entry);
    else fires.push(entry); // unknown afterReset time — still due, just not resolvable yet
  }
  const byAt = (a, b) => (a.at ?? '9999').localeCompare(b.at ?? '9999');
  fires.sort(byAt);
  beyond.sort(byAt);

  return {
    asOf: nowIso,
    pauseMode,
    // The Next-24h panel still lists fires while paused; every one comes back
    // flagged `admitted: false` with the mode named, rather than the UI having
    // to infer suppression from the banner alone.
    suppressedByPause: pauseBlocking,
    fires,
    beyond,
    disabledNeverFireCount,
  };
}

// ---- since the last visit ---------------------------------------------------
const endOf = (run) => run.finishedAt ?? null;

// A bead is judged by what became of the bead, not by the exit status: a run
// can exit ok and still hand its bead back.
function outcomeOf(run) {
  if (run.beadOutcome === 'closed') return 'finished';
  if (run.beadOutcome === 'handed-back' || run.beadOutcome === 'stranded') return 'handedBack';
  if (run.status === 'ok') return 'finished';
  if (run.status === 'fail' || run.status === 'timeout') return 'failed';
  return 'notRun'; // skipped, stopped, killed
}

// The project whose folder holds this job's folder; the deepest one wins.
function projectAt(projects, cwd) {
  return projects
    .filter((p) => p.path && (cwd === p.path || cwd?.startsWith(`${p.path}/`)))
    .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

// Counted by bead (or by job), not by run: each group is its latest outcome and
// how often it was tried. A run belongs to the window it ENDED in, so one that
// began before the visit and failed after it is still news. A skipped start is
// not a try, and speaks for its group only when nothing in it really ran.
export function sinceSummary({ runs, jobs, projects = [], titleOf = () => null, from = null, now }) {
  const fromMs = from ? Date.parse(from) : now - DEFAULT_SINCE_MS;
  const jobById = new Map(jobs.map((j) => [j.id, j]));
  const nameOf = new Map(projects.map((p) => [p.id, p.name]));
  const byKey = new Map();
  for (const run of runs) {
    const job = jobById.get(run.jobId);
    const end = endOf(run);
    if (!job || isTriage(job) || !end || !(Date.parse(end) > fromMs)) continue;
    const key = isBead(job) ? JSON.stringify([job.params._projectId, job.params._beadId]) : job.id;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({ run, job });
  }
  const counts = { finished: 0, failed: 0, handedBack: 0, notRun: 0 };
  const groups = [...byKey.values()].map((all) => {
    const tried = all.filter(({ run }) => run.status !== 'skipped');
    const { run, job } = (tried.length ? tried : all).reduce((a, b) => (byTime(endOf(b.run), endOf(a.run)) >= 0 ? b : a));
    const outcome = outcomeOf(run);
    counts[outcome]++;
    const bead = isBead(job);
    const { _projectId: projectId, _beadId: beadId } = job.params ?? {};
    return {
      kind: bead ? 'bead' : 'job',
      title: (bead ? titleOf(projectId, beadId) : null) ?? job.name,
      projectName: (bead ? nameOf.get(projectId) : projectAt(projects, job.cwd)?.name) ?? null,
      beadId: bead ? beadId : null,
      jobId: job.id, runId: run.id, outcome, tries: tried.length, at: endOf(run),
    };
  }).sort((a, b) => byTime(b.at, a.at));
  return { from: from ?? null, counts, groups };
}

// The jobs whose LATEST finished run failed or timed out. A skipped start never
// ran, so it does not clear a failure; neither does a run that is still going.
// Beads are not here: a failed bead run is a hand-back.
export function failedJobRuns({ runs, jobs }) {
  const latest = new Map();
  for (const run of runs) {
    if (!endOf(run) || run.status === 'skipped') continue;
    const had = latest.get(run.jobId);
    if (!had || byTime(endOf(run), endOf(had)) > 0) latest.set(run.jobId, run);
  }
  return jobs
    .filter((job) => !isBead(job) && !isTriage(job))
    .map((job) => ({ job, run: latest.get(job.id) }))
    .filter(({ run }) => run?.status === 'fail' || run?.status === 'timeout');
}

// ---- a dismissed failure (claude-scheduler-6ei.3) ---------------------------
// One settings row per run, like recordHold() in lib/inbox.js. It names the run,
// not the job, so a newer failure of the same job is news again.
const dismissedKey = (runId) => `dismissed:${JSON.stringify([runId])}`;

export function dismissedAt(db, runId) {
  try { return JSON.parse(getSetting(db, dismissedKey(runId)) ?? 'null')?.at ?? null; } catch { return null; }
}

export function recordDismissed(db, runId, at) {
  setSetting(db, dismissedKey(runId), JSON.stringify({ at }));
}

// ---- what starts next -------------------------------------------------------
// Will the poller start beads of this project at all? A project in `error` is
// polled, but starts nothing until it reads clean again.
const picksUp = (p) => p?.state === 'active' && !p.heldAt && !!p.autoLabel && p.enabled !== false;

// readyByProject: {state, heldAt, enabled, autoLabel, count, ids, leased, capped}.
// `ids` is the last poll's ready list, null before the first one since the
// daemon started; then the stored `count` is all there is.
// readyBeads counts every ready bead with the auto label; startsWhenRoom only
// those that start without the owner. blockedBy is why none starts right now.
export function nextSummary({ overviewNext24h, readyByProject, pause = null, budget = null }) {
  let readyBeads = 0;
  let startsWhenRoom = 0;
  for (const p of readyByProject) {
    // The snapshot can be a minute old: a bead started since is not waiting.
    const waiting = p.ids?.filter((id) => !p.leased.includes(id));
    readyBeads += waiting ? waiting.length : p.count ?? 0;
    if (picksUp(p)) startsWhenRoom += waiting ? waiting.filter((id) => !p.capped.includes(id)).length : p.count ?? 0;
  }
  const paused = pause && pause.mode !== 'off' ? { mode: pause.mode, until: pause.until ?? null } : null;
  return {
    fires: overviewNext24h.fires,
    readyBeads,
    startsWhenRoom,
    blockedBy: paused || budget ? { pause: paused, budget } : null,
  };
}

// ---- what needs the owner ---------------------------------------------------
// The order of the README. Kinds with the same rank are one group.
const RANK = {
  'waits-for-you': 0, stuck: 1, 'project-error': 2, 'ready-to-merge': 3, 'look-closer': 4,
  failed: 5, 'timed-out': 5, 'handed-back': 6,
  'behind-main': 7, 'checks-failed': 7, 'no-checks': 7, unfinished: 7,
};

function willRetry(item, projectId, beadId, project) {
  if (item.kind === 'stranded' || item.capped || !picksUp(project)) return false;
  // `bd ready` is asked for the auto label, so a bead outside it is not picked
  // up. With no snapshot yet nothing says so, and the next poll will tell.
  return !project.readyIds || project.readyIds.has(beadId);
}

// Unknown gates are never "ready": the page must not offer a merge on a guess.
function branchKind(w) {
  if (w.snapshotTip) return 'unfinished';
  if (w.gates === 'failed') return 'checks-failed';
  if (w.gates !== 'passed') return 'no-checks';
  if (w.behind > 0) return 'behind-main';
  return w.triage?.waitsForOk || w.live?.length ? 'look-closer' : 'ready-to-merge';
}

// inbox: inboxItems()'s answer, each waiting row with `gates` and `at` added.
// failedRuns: failedJobRuns(). projects: {id, name, state, heldAt, enabled,
// autoLabel, readyIds, lastError}. dismissed: run ids (claude-scheduler-6ei.3).
export function needsList({ inbox, failedRuns, projects, dismissed = new Set() }) {
  const byId = new Map(projects.map((p) => [p.id, p]));
  const retry = (h, projectId, beadId) => willRetry(h, projectId, beadId, byId.get(projectId));
  const items = [
    ...inbox.waiting.map((w) => ({
      ...w,
      kind: branchKind(w),
      ...(w.handedBack ? { handedBack: { ...w.handedBack, willRetry: retry(w.handedBack, w.projectId, w.beadId) } } : {}),
    })),
    ...inbox.handedBack.map((h) => {
      const again = retry(h, h.projectId, h.beadId);
      return { ...h, kind: h.kind === 'stranded' ? 'stuck' : again ? 'handed-back' : 'waits-for-you', willRetry: again, at: h.finishedAt };
    }),
    // `at` is null: the daemon keeps no time for when a project went wrong, and
    // its last poll is always a minute ago.
    ...projects.filter((p) => p.state === 'error').map((p) => ({
      kind: 'project-error', projectId: p.id, projectName: p.name, title: p.name, error: p.lastError ?? null, at: null,
    })),
    ...failedRuns.filter(({ run }) => !dismissed.has(run.id)).map(({ job, run }) => ({
      kind: run.status === 'timeout' ? 'timed-out' : 'failed',
      jobId: job.id, runId: run.id, title: job.name, projectName: projectAt(projects, job.cwd)?.name ?? null,
      exitCode: run.exitCode ?? null, timeoutMin: job.timeoutMin ?? null, at: endOf(run),
    })),
  ];
  const age = (i) => (i.at ? Date.parse(i.at) : Infinity);
  items.sort((a, b) => RANK[a.kind] - RANK[b.kind] || (age(a) === age(b) ? 0 : age(a) - age(b)));
  return { count: items.length, items };
}
