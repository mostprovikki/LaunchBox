// lib/triage.js — merge-triage engine, phase 1 (shadow): after a bead closes, the ten
// rules judge its branch; a branch that passes them is shown to a read-only reviewer
// run that answers with one vote. Votes are recorded. Nothing here ever merges.
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import {
  getProject, listProjects, getSetting, getTriageSettings, claimTriage, updateTriage,
  latestTriage, listTriage, findTriageJob, createJob, updateJob, getJob, getRun,
} from './db.js';
import { parseBeadId } from './branches.js';
import { latestBeadRun } from './inbox.js';
import { worktreesDir } from './paths.js';
import { runHooksDir } from './run-profile.js';
import { branchFor, worktreeName } from './worktree.js';
import { evaluateRules, gatherSignals, noteVerdict } from './triage-rules.js';
import { logTail, parseVote, triagePrompt } from './triage-review.js';

const CAP_REASON = 'this project declares no gates, so the best outcome is a quick OK';
const NOT_BUILT = 'automatic merging is not built yet';
const OFF_REASON = 'triage was switched off during the review';
const OUTCOMES = {
  shadow: { full: 'shadow', quick: 'shadow', auto: 'shadow' },
  live: { full: 'review', quick: 'waiting', auto: 'waiting' },
  off: { full: 'review', quick: 'review', auto: 'review' },
};
const usable = (p) => p && (p.state === 'active' || p.state === 'error');
const fallback = (why) => ({ vote: 'full', voteSource: 'fallback', reasons: [why] });

export function createTriage({
  db, beads, branches, runner, agents, pause = null, now = () => Date.now(), intervalMs = 60_000, reviewWaitMs = 11 * 60_000,
  worktreeRoot = () => getSetting(db, 'worktreeRoot', '') || worktreesDir(),
}) {
  const events = new EventEmitter();
  const chains = new Map(); // projectId -> promise: one project triages one branch at a time
  const inflight = new Set(); // `projectId|branch`
  const gatherFailed = new Map(); // `projectId|branch` -> `tip|message`: a read failure is reported once per tip
  const settledRefs = new Map(); // projectId -> refs signature at the last pass where every listed branch had its line
  let timer = null;

  const fail = (projectId, branch, err) => {
    if (events.listenerCount('error') > 0) events.emit('error', { projectId, branch, message: err?.message ?? String(err) });
  };
  const blocked = (p) => Boolean(p.heldAt) || Boolean(pause?.blocksSchedule?.());

  // Chain on the project's promise; a duplicate for a branch already in flight is dropped.
  function enqueue(projectId, branch, fn) {
    const key = `${projectId}|${branch}`;
    if (inflight.has(key)) return Promise.resolve();
    inflight.add(key);
    const p = (chains.get(projectId) ?? Promise.resolve())
      .then(fn)
      .catch((err) => fail(projectId, branch, err))
      .finally(() => inflight.delete(key));
    chains.set(projectId, p);
    return p;
  }

  async function startReviewer({ project, settings, row, g, ev }) {
    const { tipSha, beadId, beadRunId } = g;
    const { agent, problem } = agents.forRun(project.config, 'review');
    if (problem) return fallback(problem);
    const branch = row.branch;
    const path = join(worktreeRoot(), `triage--${worktreeName(project, beadId)}--${tipSha.slice(0, 8)}`);
    try {
      await branches.removeWorktree(project.path, path).catch(() => {});
      await branches.addDetached(project.path, tipSha, path);
      const beadRun = beadRunId ? getRun(db, beadRunId) : null;
      const beadJob = beadRun ? getJob(db, beadRun.jobId) : null;
      const spec = beadJob?.params?._beadSpec ?? null;
      const prompt = triagePrompt({
        projectName: project.name, beadId, branch, tipSha, spec, notesVerdictLine: noteVerdict(g.notes).first,
        rules: ev.results, capQuick: ev.capQuick, diff: g.diff, logTail: logTail(beadRun?.logPath), gates: beadJob?.params?._gates ?? project.config?.gates ?? null,
        gatesSeen: beadRun?.meta?.gates ?? null,
      });
      const model = settings.model ?? project.config?.defaults?.model ?? 'default';
      const fields = {
        name: `triage: ${project.name} ${beadId}`, type: agent.id, cwd: path, enabled: false,
        schedule: { type: 'once', at: '2020-01-01T00:00:00.000Z' }, timeoutMin: 10, notify: 'never',
        params: {
          _kind: 'triage', prompt, model, permMode: 'default', _projectId: project.id, _projectPath: project.path,
          _commonDir: await branches.commonDir(project.path), _triage: { beadId, branch, tipSha, triageId: row.id },
        },
      };
      const old = findTriageJob(db, project.id, beadId);
      let job;
      if (old) { updateJob(db, old.id, fields); job = getJob(db, old.id); } else job = createJob(db, fields);

      const before = await branches.refSnapshot(project.path);
      const started = runner.start(job, 'triage');
      updateTriage(db, row.id, { triageRunId: started.id });
      const startedRow = getRun(db, started.id) ?? started;
      if (startedRow.status === 'skipped') {
        return fallback(`the budget guard refused the review: ${startedRow.meta?.skipReason ?? 'no reason given'}`);
      }
      // `start()` can finish a run before it returns (a refused spawn): then `done` is already gone.
      const over = !['running', 'queued'].includes(startedRow.status);
      // The clock runs only while the run is `running`: a queued run (the runner is at capacity)
      // waits with no clock, and the clock starts once, when the row turns `running`.
      const status = over ? (startedRow.status === 'success' ? 'ok' : startedRow.status) : await new Promise((resolve) => {
        const evt = `done:${started.id}`;
        let clock = null;
        const finish = (v) => {
          clearTimeout(clock);
          runner.events.off(evt, onDone);
          runner.events.off('change', onChange);
          resolve(v);
        };
        function onDone(st) { finish(st); }
        const arm = () => {
          if (clock) return;
          clock = setTimeout(() => finish('timeout'), reviewWaitMs);
          clock.unref?.();
        };
        // running: start the clock once; queued: keep waiting; anything else (or no row) ends the wait.
        function onChange() {
          const st = getRun(db, started.id)?.status;
          if (st === 'running') arm();
          else if (st !== 'queued') finish(st === undefined ? 'gone' : st === 'success' ? 'ok' : st);
        }
        runner.events.on(evt, onDone);
        runner.events.on('change', onChange);
        if (startedRow.status === 'running') arm();
      });
      if (status !== 'ok') return fallback(status === 'timeout' ? 'the review timed out' : `the review ended ${status}`);

      // Only the default branch and the triaged branch: other scheduler/* refs belong to bead runs.
      const after = await branches.refSnapshot(project.path);
      const ref = `refs/heads/${branch}`;
      const moved = [];
      if (before.baseSha !== after.baseSha) moved.push(`refs/heads/${before.baseBranch}`);
      if (before.refs?.[ref] !== after.refs?.[ref]) moved.push(ref);
      // A moved ref sends this branch to full review and nothing more (owner, 2026-12-19): the
      // reviewer has no tool that can move a ref, so the cause is almost always the owner's own
      // commit or merge on the default branch. Bead runs keep their own tamper check.
      if (moved.length) return fallback('a git ref moved during the review');
      const v = parseVote(getRun(db, started.id)?.meta?.resultText ?? '', tipSha);
      return v.readable ? { vote: v.vote, voteSource: 'reviewer', reasons: v.reasons } : fallback(v.reasons[0]);
    } catch (err) {
      return fallback(`the review could not be started: ${err.message}`);
    } finally {
      await branches.removeWorktree(project.path, path).catch(() => {});
    }
  }

  // Step 8: re-read the settings NOW; the row's mode stays what it was at the claim.
  function decide({ project, row, ev, result }) {
    const reasons = [...result.reasons];
    let vote = result.vote;
    if (vote === 'auto' && ev.capQuick) { vote = 'quick'; reasons.push(CAP_REASON); }
    const mode = getTriageSettings(db, project.id).mode;
    const outcome = OUTCOMES[mode]?.[vote] ?? 'review';
    if (vote === 'auto' && mode === 'live') reasons.push(NOT_BUILT);
    if (vote === 'auto' && mode === 'off') reasons.push(OFF_REASON);
    updateTriage(db, row.id, {
      state: 'done', outcome, vote, voteSource: result.voteSource, rules: ev.results, reasons,
      decidedAt: new Date().toISOString(),
    });
    events.emit('voted', { projectId: project.id, branch: row.branch, tipSha: row.tipSha, vote, outcome });
  }

  async function finishRow({ project, settings, row, g, ev }) {
    const result = ev.pass
      ? await startReviewer({ project, settings, row, g, ev })
      : { vote: 'full', voteSource: 'rules', reasons: ev.results.filter((r) => !r.ok).map((r) => r.reason) };
    decide({ project, row, ev, result });
  }

  const gather = (project, branch, settings) => gatherSignals({
    db, project, branch, beads, branches, settings, hooksDir: runHooksDir(project.id),
  });

  async function run(projectId, branch) {
    const project = getProject(db, projectId);
    if (!usable(project)) return;
    const settings = getTriageSettings(db, projectId);
    if (settings.mode === 'off') return;
    if (blocked(project)) { events.emit('deferred', { projectId, branch, why: project.heldAt ? 'the project is on hold' : 'the schedule is paused' }); return; }

    // Rule 10 (and 1) first: cheap, and an ineligible branch costs no other git work.
    const beadId = parseBeadId(branch);
    const bRun = beadId ? latestBeadRun(db, projectId, beadId) : null;
    let tip;
    try { tip = await branches.tipOf(project.path, branch); } catch { return; }
    const endTip = bRun ? getRun(db, bRun.runId)?.meta?.endTip ?? null : null;
    const cheap = {
      mode: settings.mode, onSince: settings.onSince, tipSha: tip,
      run: bRun ? { beadOutcome: bRun.beadOutcome, finishedAt: bRun.finishedAt, endTip } : null,
    };
    if (!evaluateRules(cheap, settings).eligible) return;

    let g;
    const failKey = `${projectId}|${branch}`;
    try { g = await gather(project, branch, settings); } catch (err) {
      // No row exists yet, so every sweep would try again and log again: say it once per tip and message.
      const seen = `${tip}|${err?.message ?? err}`;
      if (err?.code !== 'unknown-branch' && gatherFailed.get(failKey) !== seen) { gatherFailed.set(failKey, seen); fail(projectId, branch, err); }
      return;
    }
    gatherFailed.delete(failKey);
    const ev = evaluateRules(g.signals, settings);
    const row = claimTriage(db, { projectId, branch, beadId: g.beadId, tipSha: g.tipSha, beadRunId: g.beadRunId, mode: settings.mode });
    if (!row) return;
    await finishRow({ project, settings, row, g, ev });
  }

  // A row left `triaging` by a dead daemon: run the reviewer again once, then give up.
  async function resume(project, row) {
    const settings = getTriageSettings(db, project.id);
    if (row.attempts >= 1) {
      decide({ project, row, ev: { results: [], capQuick: false }, result: fallback('the review was interrupted twice') });
      return;
    }
    row = updateTriage(db, row.id, { attempts: 1 });
    let g;
    try { g = await gather(project, row.branch, settings); } catch { g = null; }
    if (!g || g.tipSha !== row.tipSha) {
      decide({ project, row, ev: { results: [], capQuick: false }, result: fallback('the branch moved during the review') });
      return;
    }
    await finishRow({ project, settings, row, g, ev: evaluateRules(g.signals, settings) });
  }

  async function sweep() {
    const jobs = [];
    for (const project of listProjects(db)) {
      if (!usable(project)) continue;
      if (getTriageSettings(db, project.id).mode === 'off') {
        settledRefs.delete(project.id);
        // Switched off during a review: close what a crash left `triaging`. No reviewer, no git work.
        for (const row of listTriage(db, { projectId: project.id, state: 'triaging', limit: 500 })) {
          const live = row.triageRunId ? getRun(db, row.triageRunId)?.status : null;
          if (live === 'running' || live === 'queued' || inflight.has(`${project.id}|${row.branch}`)) continue;
          decide({ project, row, ev: { results: [], capQuick: false }, result: fallback(OFF_REASON) });
        }
        continue;
      }
      if (blocked(project)) continue;
      for (const row of listTriage(db, { projectId: project.id, state: 'triaging', limit: 500 })) {
        const live = row.triageRunId ? getRun(db, row.triageRunId)?.status : null;
        if (live === 'running' || live === 'queued' || inflight.has(`${project.id}|${row.branch}`)) continue;
        jobs.push(enqueue(project.id, row.branch, () => resume(project, row)));
      }
      // Taken before the listing, so a ref that moves during it shows up next sweep. A pass where every
      // listed branch already had its line is remembered; the same signature then skips the listing.
      const refs = await branches.refsSignature?.(project.path).catch(() => null) ?? null;
      if (refs !== null && settledRefs.get(project.id) === refs) continue;
      settledRefs.delete(project.id);
      let listed = null;
      try { listed = await branches.list(project.path); } catch (err) { fail(project.id, null, err); }
      let pending = listed === null;
      for (const b of listed ?? []) {
        const last = latestTriage(db, project.id, b.branch);
        if (last && last.tipSha.startsWith(b.tipSha)) continue;
        pending = true;
        jobs.push(triageBranch(project.id, b.branch));
      }
      if (!pending && refs !== null) settledRefs.set(project.id, refs);
    }
    await Promise.all(jobs);
  }

  function triageBranch(projectId, branch) {
    return enqueue(projectId, branch, () => run(projectId, branch));
  }

  function onSettled({ projectId, beadId, outcome }) {
    if (outcome !== 'closed') return Promise.resolve();
    const project = getProject(db, projectId);
    if (!project) return Promise.resolve();
    return triageBranch(projectId, branchFor(project, beadId));
  }

  const safeSweep = () => sweep().catch((err) => fail(null, null, err));
  function start() {
    if (timer) return;
    safeSweep();
    timer = setInterval(safeSweep, intervalMs);
    timer.unref?.();
  }
  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { events, onSettled, triageBranch, sweep, start, stop };
}
