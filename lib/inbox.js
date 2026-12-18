// lib/inbox.js — the ONE definition of "needs me" (claude-scheduler-btv.22).
// docs/design/launchbox.md §6 "one number, one place": the Inbox list, its nav
// badge and Overview's needs-me count all read inboxItems(), so they cannot drift.
//
//   waiting     unmerged scheduler/* branches in every registered project
//               (lib/branches.js list(), which already drops merged ones).
//   handedBack  beads whose LATEST run came back 'handed-back' or 'stranded'.
//               A later 'closed' run — or a run in flight (outcome still NULL)
//               — takes the bead out; any earlier failure does not count.
//               So does a Hold (btv.23) placed after that run, until it lapses.
//               So does the bead's absence from its project's last `bd ready`
//               snapshot (w47): closed, deferred, claimed or now blocked in bd,
//               even by hand outside LaunchBox. A project never polled has no
//               snapshot, and then the row stays.
//   one row     a bead that is both waiting and handed back is listed once,
//               under waiting, carrying the hand-back as `handedBack` (w47).
import { listProjects, getSetting, setSetting, latestTriage, listTriage } from './db.js';
import { retryCapped } from './projects.js';

export const HOLD_DAYS = 7;
const HOLD_KEY = 'hold:';
const holdKey = (projectId, beadId) => `${HOLD_KEY}${JSON.stringify([projectId, beadId])}`;

// The settings table, not bd's defer_until: reading that back would cost one bd
// call per handed-back row on every Inbox poll, and needs no schema change here.
export function recordHold(db, projectId, beadId, { at, until }) {
  setSetting(db, holdKey(projectId, beadId), JSON.stringify({ at, until }));
}

function holdOf(db, projectId, beadId) {
  try { return JSON.parse(getSetting(db, holdKey(projectId, beadId)) ?? 'null'); } catch { return null; }
}

// A hold covers the run it was placed on, not every later one: a hand-back
// that finishes after it is new news. It lapses with the defer it mirrors.
function held(db, r, now = Date.now()) {
  const h = holdOf(db, r.projectId, r.beadId);
  return !!h && Date.parse(h.until) > now && Date.parse(h.at) >= Date.parse(r.finishedAt);
}

// Is this a bead the scheduler has run in THIS project? The Hold route's
// validation: it bounds `bd defer` to ids from the project's own graph (the
// project row stores no prefix, and asking bd would run bd before refusing).
export function knownBead(db, projectId, beadId) {
  return !!db.prepare(`SELECT 1 FROM jobs WHERE json_extract(params, '$._projectId') = ?
    AND json_extract(params, '$._beadId') = ? LIMIT 1`).get(projectId, beadId);
}

const REASON_CHARS = 600;
const INBOX_OUTCOMES = new Set(['handed-back', 'stranded']);

// Latest run per (projectId, beadId), across however many job rows carry that
// identity. rowid breaks createdAt ties (two runs inside one millisecond).
const LATEST_BEAD_RUNS = `
  SELECT * FROM (
    SELECT r.id AS runId, r.status, r.finishedAt, r.meta, r.beadOutcome,
           json_extract(j.params, '$._projectId') AS projectId,
           json_extract(j.params, '$._beadId') AS beadId,
           ROW_NUMBER() OVER (
             PARTITION BY json_extract(j.params, '$._projectId'), json_extract(j.params, '$._beadId')
             ORDER BY r.createdAt DESC, r.rowid DESC
           ) AS rn
    FROM runs r JOIN jobs j ON j.id = r.jobId
    WHERE json_extract(j.params, '$._beadId') IS NOT NULL
      AND r.status != 'skipped'
  ) WHERE rn = 1`;

// A guard-skipped row never started (lib/runner.js), so it is not the bead's
// latest run: it must not hide a hand-back (frontdesk review, Task 7).
// The newest run of one bead that is not `skipped`, or null.
export function latestBeadRun(db, projectId, beadId) {
  const r = db.prepare(`SELECT r.id AS runId, r.status, r.beadOutcome, r.finishedAt
    FROM runs r JOIN jobs j ON j.id = r.jobId
    WHERE json_extract(j.params, '$._projectId') = ? AND json_extract(j.params, '$._beadId') = ?
      AND r.status != 'skipped'
    ORDER BY r.createdAt DESC, r.rowid DESC LIMIT 1`).get(projectId, beadId);
  return r ?? null;
}

// Bead titles (btv.26), keyed "projectId|beadId", from the bead job rows: one
// query per poll, never a bd call per row. `_beadTitle` is written on every
// run; a row minted before it existed falls back to its name, which
// materialise() writes as "<project name>: <title>" — only when that prefix
// still matches, since a renamed project's old name would read as the title.
const BEAD_JOBS = `SELECT name, json_extract(params, '$._projectId') AS projectId,
    json_extract(params, '$._beadId') AS beadId, json_extract(params, '$._beadTitle') AS title
  FROM jobs WHERE json_extract(params, '$._beadId') IS NOT NULL`;

const projectNames = (projects) => new Map(projects.map((p) => [p.id, p.name]));

export function beadTitles(db, names) {
  const titles = new Map();
  for (const j of db.prepare(BEAD_JOBS).all()) {
    let title = typeof j.title === 'string' && j.title ? j.title : null;
    const prefix = names.has(j.projectId) ? `${names.get(j.projectId)}: ` : null;
    if (!title && prefix && j.name?.startsWith(prefix)) title = j.name.slice(prefix.length) || null;
    titles.set(`${j.projectId}|${j.beadId}`, title);
  }
  return (projectId, beadId) => titles.get(`${projectId}|${beadId}`) ?? null;
}

function reasonOf(meta) {
  let text = null;
  try { text = meta ? JSON.parse(meta)?.resultText : null; } catch { /* unreadable meta reads as absent */ }
  return typeof text === 'string' && text ? text.slice(-REASON_CHARS) : null;
}

// `readyIdsFor(projectId)` is the poller's last ready snapshot (a Set of bead
// ids), or null when that project has not been polled since the daemon started.
// A stranded bead is left claimed, so it is never ready: it stays until the
// poller has read it in bd as closed, deferred or no longer the scheduler's
// (`strandedResolved`, claude-scheduler-pf3).
const stillReady = (readyIdsFor, r, strandedResolved = null) => {
  if (r.beadOutcome === 'stranded') return !strandedResolved?.(r.projectId, r.beadId);
  const ids = readyIdsFor?.(r.projectId);
  return !ids || ids.has(r.beadId);
};

const capOf = (db, projectId, beadId) => {
  const { capped, until } = retryCapped(db, projectId, beadId);
  return { capped, until };
};

export function handedBackItems(db, projects = listProjects(db), titleOf = beadTitles(db, projectNames(projects)), readyIdsFor = null, strandedResolved = null) {
  const names = projectNames(projects);
  return db.prepare(LATEST_BEAD_RUNS).all()
    .filter((r) => INBOX_OUTCOMES.has(r.beadOutcome) && !held(db, r) && stillReady(readyIdsFor, r, strandedResolved))
    .map((r) => ({
      kind: r.beadOutcome,
      projectId: r.projectId,
      projectName: names.get(r.projectId) ?? null,
      beadId: r.beadId,
      title: titleOf(r.projectId, r.beadId),
      runId: r.runId,
      finishedAt: r.finishedAt,
      status: r.status,
      reason: reasonOf(r.meta),
      // The retry cap (lib/projects.js retryCapped, the one place the rule lives).
      ...capOf(db, r.projectId, r.beadId),
    }));
}

// A project whose repo git cannot read loses its branches, not the whole
// Inbox — and is named in `errors` so a short count is never silent.
export const MERGED_DAYS = 7;

// A triage row as the Inbox and the branches route show it. `reasons` and rule
// reasons were written by a model from branch text: they leave here as JSON
// strings only, never as markup or a command.
export function triageView(row) {
  if (!row) return null;
  return {
    state: row.state,
    outcome: row.outcome,
    vote: row.vote,
    voteSource: row.voteSource,
    reasons: row.reasons ?? [],
    failedRules: (row.rules ?? []).filter((r) => r.ok === false).map((r) => ({ n: r.n, reason: r.reason })),
    waitsForOk: row.state === 'done' && row.outcome === 'waiting',
  };
}

// The newest triage row for a branch, only if it judged the tip now listed
// (`tipSha` from branches.list is the short sha; the row holds the full one).
export function triageForTip(db, projectId, branch, shortTip) {
  const row = latestTriage(db, projectId, branch);
  return row && shortTip && row.tipSha.startsWith(shortTip) ? triageView(row) : null;
}

export async function inboxItems(db, { branches, projects = listProjects(db), readyIdsFor = null, strandedResolved = null, now = () => Date.now() } = {}) {
  const waiting = [];
  const errors = [];
  const titleOf = beadTitles(db, projectNames(projects));
  if (branches) {
    const lists = await Promise.all(projects.map((p) => branches.list(p.path)
      .then((rows) => ({ p, rows }), (err) => ({ p, err }))));
    for (const { p, rows, err } of lists) {
      if (err) { errors.push({ projectId: p.id, projectName: p.name, error: err?.message ?? String(err) }); continue; }
      for (const r of rows) waiting.push({ projectId: p.id, projectName: p.name, ...r, title: titleOf(p.id, r.beadId), triage: triageForTip(db, p.id, r.branch, r.tipSha) });
    }
  }
  const waitingByBead = new Map(waiting.filter((w) => w.beadId).map((w) => [`${w.projectId}|${w.beadId}`, w]));
  const handedBack = [];
  for (const h of handedBackItems(db, projects, titleOf, readyIdsFor, strandedResolved)) {
    const w = waitingByBead.get(`${h.projectId}|${h.beadId}`);
    if (!w) { handedBack.push(h); continue; }
    w.handedBack = { kind: h.kind, runId: h.runId, finishedAt: h.finishedAt, status: h.status, reason: h.reason, capped: h.capped, until: h.until };
  }
  const names = projectNames(projects);
  const paths = new Map(projects.map((p) => [p.id, p.path]));
  const cutoff = now() - MERGED_DAYS * 86400e3;
  const merged = listTriage(db, { outcome: 'auto-merged', limit: 1000 })
    .filter((r) => r.mergedAt && Date.parse(r.mergedAt) >= cutoff && names.has(r.projectId))
    .sort((a, b) => Date.parse(b.mergedAt) - Date.parse(a.mergedAt))
    .map((r) => ({
      projectId: r.projectId, projectName: names.get(r.projectId) ?? null, path: paths.get(r.projectId) ?? null,
      beadId: r.beadId, title: titleOf(r.projectId, r.beadId), branch: r.branch,
      oldHead: r.oldHead, newHead: r.newHead, mergedAt: r.mergedAt, reasons: r.reasons ?? [],
      undo: `git revert --no-edit ${r.oldHead}..${r.newHead}`,
    }));
  // `merged` is a digest, not a needs-me item: it never enters `count`.
  return { asOf: new Date(now()).toISOString(), count: waiting.length + handedBack.length, waiting, handedBack, errors, merged };
}
