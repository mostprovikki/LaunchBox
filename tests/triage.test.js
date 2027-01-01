// tests/triage.test.js — the merge-triage engine (phase 1: shadow, nothing merges).
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agents, tmpData } from './helpers.js';
import {
  openDb, createProject, createJob, insertRun, updateRun, getRun, setTriageMode, setProjectHold,
  latestTriage, listTriage, claimTriage, updateTriage, getSetting, getJob, updateJob,
} from '../lib/db.js';
import { createBranches } from '../lib/branches.js';
import { branchFor } from '../lib/worktree.js';
import { createTriage } from '../lib/triage.js';

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-triage-eng-'));
  g(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a\n'); g(dir, 'add', 'a.txt'); g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
function branchWithCommit(dir, name, file, msg, base = 'main') {
  g(dir, 'checkout', '-q', '-b', name);
  writeFileSync(join(dir, file), `${msg}\n`); g(dir, 'add', file); g(dir, 'commit', '-q', '-m', msg);
  g(dir, 'checkout', '-q', base);
}

// Records starts; the test finishes a run with (status, resultText), as the real runner would.
function fakeRunner(db, { skip = null, endAtStart = null, queue = false } = {}) {
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const starts = [];
  let n = 0;
  return {
    events, starts,
    start(job, trigger) {
      const id = `rv-${++n}`;
      const status = skip ? 'skipped' : (endAtStart ?? (queue ? 'queued' : 'running'));
      db.prepare('INSERT INTO runs (id, jobId, status, trigger, createdAt) VALUES (?, ?, ?, ?, ?)').run(id, job.id, status, trigger, new Date().toISOString());
      if (skip) updateRun(db, id, { meta: JSON.stringify({ skipReason: skip }) });
      starts.push({ job, trigger, id });
      if (endAtStart) events.emit(`done:${id}`, endAtStart); // before start() returns, like a refused spawn
      return { id, jobId: job.id, status, trigger };
    },
    finish(id, status, said = null) {
      if (said != null) db.prepare('UPDATE runs SET meta = ? WHERE id = ?').run(JSON.stringify({ resultText: said }), id);
      db.prepare('UPDATE runs SET status = ? WHERE id = ?').run(status === 'ok' ? 'success' : status, id);
      events.emit(`done:${id}`, status);
    },
  };
}

// A review is about 30 git commands in a row, and a busy Mac takes a second for each.
const SLOW_MAC = 120_000;
const waitFor = async (fn, what = 'condition') => {
  for (const end = Date.now() + SLOW_MAC / 2; Date.now() < end;) { if (fn()) return; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error('timed out waiting for ' + what);
};
const ONSINCE = '2026-12-01T00:00:00.000Z';

// A project in shadow mode with one closed bead (sp-1) on a branch that passes all ten rules.
function world({ mode = 'shadow', config = { gates: 'npm test' }, notes, outcome = 'closed', onSince = ONSINCE, runOpts = {}, pause = null, wrap = (b) => b, triageOpts = {} } = {}) {
  tmpData();
  const dir = repo();
  const root = mkdtempSync(join(tmpdir(), 'cs-triage-root-'));
  const db = openDb(join(tmpData(), 'test.db'));
  const project = createProject(db, { name: 'demo', path: dir, state: 'active', config });
  const branch = branchFor(project, 'sp-1');
  branchWithCommit(dir, branch, 'lib-b.txt', 'feat: b (sp-1)');
  const tip = g(dir, 'rev-parse', branch).trim();
  setTriageMode(db, project.id, mode, { at: onSince });
  const noteText = notes ?? (config.gates ? `run: gates passed — branch ${branch}\n` : `run: no gates — branch ${branch}\n`);
  const bdState = { notes: noteText, description: 'BD-NOW-DESC' };
  const beads = { get: async () => ({ notes: bdState.notes, description: bdState.description }) };
  const beadJob = createJob(db, {
    name: 'demo: sp-1', type: 'claude', cwd: tmpdir(), enabled: false, schedule: { type: 'once', at: ONSINCE },
    params: { prompt: 'x', _projectId: project.id, _beadId: 'sp-1', _beadSpec: { title: 'Add b', description: 'SPEC-DESC', acceptance: 'b exists', notesLen: 0 } },
  });
  const closeRun = (endTip, finishedAt = '2026-12-02T00:00:00.000Z', beadOutcome = outcome, extra = {}) => {
    const run = insertRun(db, { jobId: beadJob.id, status: 'success', trigger: 'manual' });
    updateRun(db, run.id, { status: 'success', finishedAt, beadOutcome, meta: JSON.stringify({ endTip, ...extra }) });
    return run;
  };
  closeRun(tip);
  const runner = fakeRunner(db, runOpts);
  const real = createBranches();
  const triage = createTriage({ agents, db, beads, branches: wrap(real), runner, pause, intervalMs: 3_600_000, worktreeRoot: () => root, ...triageOpts });
  const vote = (over = {}) => JSON.stringify({ vote: 'auto', reasons: ['small and tested'], tipSha: tip, ...over });
  const cleanup = () => { triage.stop(); db.close?.(); rmSync(dir, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); };
  const settle = () => triage.onSettled({ projectId: project.id, beadId: 'sp-1', outcome: 'closed' });
  const mainSha = () => g(dir, 'rev-parse', 'main').trim();
  return { beadJob, beads, db, dir, root, project, branch, tip, triage, runner, vote, cleanup, settle, mainSha, bdState, closeRun, real };
}

test('a closed bead in a shadow project is reviewed and recorded, and nothing merges', async () => {
  const w = world();
  try {
    const main0 = w.mainSha();
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1, 'reviewer start');
    w.runner.finish(w.runner.starts[0].id, 'ok', w.vote({ reasons: ['looks fine'] }));
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.outcome, 'shadow'); assert.equal(row.voteSource, 'reviewer'); assert.equal(row.vote, 'auto');
    assert.equal(row.state, 'done'); assert.equal(row.mode, 'shadow');
    assert.deepEqual(row.reasons, ['looks fine']);
    assert.equal(row.rules.length, 10);
    assert.equal(row.triageRunId, 'rv-1');
    assert.equal(w.mainSha(), main0);
  } finally { w.cleanup(); }
});

test('an auto vote in a live project waits for the owner, and nothing merges', async () => {
  const w = world({ mode: 'live' });
  try {
    const main0 = w.mainSha();
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.outcome, 'waiting');
    assert.ok(row.reasons.includes('automatic merging is not built yet'));
    assert.equal(w.mainSha(), main0);
  } finally { w.cleanup(); }
});

test('a review goes to no program that sets no limits for one: full review, and nothing starts', async () => {
  const w = world({ config: { gates: 'npm test', agent: 'command' } });
  try {
    await w.settle();
    assert.equal(w.runner.starts.length, 0);
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.deepEqual([row.vote, row.voteSource, row.state], ['full', 'fallback', 'done']);
    assert.match(row.reasons.join(' '), /agent is "command"/);
  } finally { w.cleanup(); }
});

test('a failed rule records full review with its reason and starts no reviewer', async () => {
  const w = world({ notes: 'run: gates failed — branch x\n' });
  try {
    await w.settle();
    assert.equal(w.runner.starts.length, 0);
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.vote, 'full'); assert.equal(row.voteSource, 'rules'); assert.equal(row.outcome, 'shadow');
    assert.match(row.reasons.join(' '), /gates failed/);
  } finally { w.cleanup(); }
});

test('a handed-back bead\'s branch is never triaged, even when its note says gates passed', async () => {
  const w = world({ outcome: 'handed-back' });
  try {
    await w.triage.triageBranch(w.project.id, w.branch);
    await w.triage.onSettled({ projectId: w.project.id, beadId: 'sp-1', outcome: 'handed-back' });
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 0);
    assert.equal(w.runner.starts.length, 0);
  } finally { w.cleanup(); }
});

test('a branch already waiting when the switch went on is left alone', async () => {
  const w = world({ onSince: '2026-12-10T00:00:00.000Z' }); // the run finished 2026-12-02
  try {
    await w.triage.triageBranch(w.project.id, w.branch);
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 0);
    assert.equal(w.runner.starts.length, 0);
  } finally { w.cleanup(); }
});

test('an unreadable vote, a timeout, a budget refusal and a wrong tipSha each record full review', async () => {
  const cases = [
    { name: 'unreadable', status: 'ok', said: 'I think it is fine.', reason: /could not be read/ },
    { name: 'timeout', status: 'timeout', said: null, reason: /timed out/ },
    { name: 'budget', skip: 'weekly cap reached', reason: /budget guard refused the review: weekly cap reached/ },
    { name: 'wrong tip', status: 'ok', said: (w) => w.vote({ tipSha: 'b'.repeat(40) }), reason: /tipSha/ },
  ];
  for (const c of cases) {
    const w = world({ runOpts: c.skip ? { skip: c.skip } : {} });
    try {
      const p = w.settle();
      if (!c.skip) {
        await waitFor(() => w.runner.starts.length === 1, c.name);
        w.runner.finish('rv-1', c.status, typeof c.said === 'function' ? c.said(w) : c.said);
      }
      await p;
      const row = latestTriage(w.db, w.project.id, w.branch);
      assert.equal(row.vote, 'full', c.name); assert.equal(row.voteSource, 'fallback', c.name);
      assert.match(row.reasons.join(' '), c.reason, c.name);
    } finally { w.cleanup(); }
  }
});

test('auto with no gates declared becomes a quick OK, with the reason', async () => {
  const w = world({ config: {} });
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.vote, 'quick');
    assert.ok(row.reasons.includes('this project declares no gates, so the best outcome is a quick OK'));
  } finally { w.cleanup(); }
});

test('the reviewer\'s job carries no _beadId, uses the triage trigger, and its worktree is gone after the run', async () => {
  const w = world();
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    const { job, trigger } = w.runner.starts[0];
    assert.equal(trigger, 'triage');
    assert.equal('_beadId' in job.params, false);
    assert.equal(job.params._kind, 'triage');
    assert.equal(job.params._triage.tipSha, w.tip);
    assert.equal(job.params._triage.beadId, 'sp-1');
    assert.equal(job.params._projectPath, w.project.path);
    assert.ok(job.params._commonDir);
    assert.equal(job.params.permMode, 'default');
    assert.equal(job.enabled, false); assert.equal(job.timeoutMin, 10); assert.equal(job.notify, 'never');
    assert.ok(job.cwd.startsWith(w.root) && job.cwd.includes(`triage--`) && job.cwd.endsWith(w.tip.slice(0, 8)));
    assert.equal(readdirSync(w.root).length, 1, 'worktree exists while reviewing');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    assert.deepEqual(readdirSync(w.root), []);
  } finally { w.cleanup(); }
});

test('a ref that moves during a review sends the branch to full review and does not mark the project tampered', async () => {
  const w = world();
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    g(w.dir, 'commit', '-q', '--allow-empty', '-m', 'sneaky');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.vote, 'full'); assert.equal(row.voteSource, 'fallback');
    assert.match(row.reasons.join(' '), /ref moved/);
    // Owner, 2026-12-19: the reviewer has no tool that can move a ref, so the usual cause is the
    // owner's own commit or merge on main. The branch goes to full review; merging stays open.
    assert.equal(getSetting(w.db, `refTampered:${w.project.id}`, ''), '');
  } finally { w.cleanup(); }
});

test('a bead run committing during a review does not tamper', async () => {
  const w = world();
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    branchWithCommit(w.dir, branchFor(w.project, 'sp-2'), 'other.txt', 'feat: other (sp-2)');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.voteSource, 'reviewer'); assert.equal(row.vote, 'auto');
    assert.equal(getSetting(w.db, `refTampered:${w.project.id}`, ''), '');
  } finally { w.cleanup(); }
});

test('the switch turned off during the review means nothing merges', async () => {
  const w = world({ mode: 'live' });
  try {
    const main0 = w.mainSha();
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    setTriageMode(w.db, w.project.id, 'off');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.outcome, 'review'); assert.equal(row.mode, 'live');
    assert.ok(row.reasons.includes('triage was switched off during the review'));
    assert.equal(w.mainSha(), main0);
  } finally { w.cleanup(); }
});

test('sweeps of a held or paused project say nothing: no deferred event per sweep', async () => {
  const paused = { on: false, blocksSchedule() { return this.on; } };
  const w = world({ pause: paused });
  try {
    const deferred = [];
    w.triage.events.on('deferred', (e) => deferred.push(e));
    setProjectHold(w.db, w.project.id, '2026-12-05T00:00:00.000Z');
    for (let i = 0; i < 3; i++) await w.triage.sweep();
    setProjectHold(w.db, w.project.id, null);
    paused.on = true;
    for (let i = 0; i < 3; i++) await w.triage.sweep();
    assert.equal(deferred.length, 0);
    assert.equal(w.runner.starts.length, 0);
  } finally { w.cleanup(); }
});

test('a held project or a global pause starts no reviewer until it lifts', async () => {
  const paused = { on: false, blocksSchedule() { return this.on; } };
  const w = world({ pause: paused });
  try {
    const deferred = [];
    w.triage.events.on('deferred', (e) => deferred.push(e));
    setProjectHold(w.db, w.project.id, '2026-12-05T00:00:00.000Z');
    await w.settle();
    await w.triage.sweep();
    assert.equal(w.runner.starts.length, 0);
    assert.equal(deferred.length, 1);
    setProjectHold(w.db, w.project.id, null);
    paused.on = true;
    await w.settle();
    await w.triage.sweep();
    assert.equal(w.runner.starts.length, 0);
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 0);
    paused.on = false;
    const p = w.triage.sweep();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 1);
  } finally { w.cleanup(); }
});

test('a reviewer run interrupted by a restart is run again once, then counts as full', async () => {
  const w = world();
  try {
    const first = w.settle(); // the daemon dies mid-review: this promise is abandoned
    first.catch(() => {});
    await waitFor(() => w.runner.starts.length === 1);
    updateRun(w.db, 'rv-1', { status: 'fail' });
    const again = createTriage({ agents, db: w.db, beads: w.beads, branches: w.real, runner: w.runner, worktreeRoot: () => w.root });
    const p = again.sweep();
    await waitFor(() => w.runner.starts.length === 2, 'second reviewer');
    w.runner.finish('rv-2', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.attempts, 1); assert.equal(row.voteSource, 'reviewer'); assert.equal(row.state, 'done');
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 1);
  } finally { w.cleanup(); }

  const x = world();
  try {
    const row = claimTriage(x.db, { projectId: x.project.id, branch: x.branch, beadId: 'sp-1', tipSha: x.tip, mode: 'shadow' });
    updateTriage(x.db, row.id, { attempts: 1, triageRunId: 'gone' });
    await x.triage.sweep();
    const done = latestTriage(x.db, x.project.id, x.branch);
    assert.equal(x.runner.starts.length, 0);
    assert.equal(done.vote, 'full'); assert.equal(done.voteSource, 'fallback');
    assert.ok(done.reasons.includes('the review was interrupted twice'));
  } finally { x.cleanup(); }
});

test('a review left unfinished when the switch went off is closed, not restarted', async () => {
  const w = world();
  try {
    const row = claimTriage(w.db, { projectId: w.project.id, branch: w.branch, beadId: 'sp-1', tipSha: w.tip, mode: 'shadow' });
    updateTriage(w.db, row.id, { triageRunId: 'gone' });
    setTriageMode(w.db, w.project.id, 'off');
    const calls = [];
    const spy = createTriage({
    agents,
      db: w.db, beads: w.beads, runner: w.runner, intervalMs: 3_600_000, worktreeRoot: () => w.root,
      branches: new Proxy(w.real, { get: (t, k) => (typeof t[k] === 'function' ? (...a) => { calls.push(k); return t[k](...a); } : t[k]) }),
    });
    await spy.sweep();
    const done = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(done.state, 'done');
    assert.equal(done.vote, 'full'); assert.equal(done.voteSource, 'fallback'); assert.equal(done.outcome, 'review');
    assert.deepEqual(done.reasons, ['triage was switched off during the review']);
    assert.equal(w.runner.starts.length, 0, 'no reviewer starts');
    assert.deepEqual(calls, [], 'no git work for an off project');
    // A row whose reviewer run is still running is left alone.
    const live = claimTriage(w.db, { projectId: w.project.id, branch: 'scheduler/x--sp-9', beadId: 'sp-9', tipSha: 'c'.repeat(40), mode: 'shadow' });
    w.db.prepare("INSERT INTO runs (id, jobId, status, trigger, createdAt) VALUES ('rv-live', (SELECT id FROM jobs LIMIT 1), 'running', 'triage', ?)").run(new Date().toISOString());
    updateTriage(w.db, live.id, { triageRunId: 'rv-live' });
    await spy.sweep();
    assert.equal(latestTriage(w.db, w.project.id, 'scheduler/x--sp-9').state, 'triaging');
  } finally { w.cleanup(); }
});

test('the daemon-start sweep triages a waiting branch with no triage line, once', async () => {
  let numstats = 0;
  const w = world({ wrap: (b) => ({ ...b, numstat: (...a) => { numstats++; return b.numstat(...a); } }) });
  try {
    const a = w.triage.sweep();
    const b = w.triage.sweep();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await Promise.all([a, b]);
    assert.equal(w.runner.starts.length, 1);
    assert.equal(numstats, 1, 'the duplicate call is dropped before any git work');
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 1);
    await w.triage.sweep();
    assert.equal(w.runner.starts.length, 1, 'a branch with a line for its tip is left alone');
  } finally { w.cleanup(); }
});

test('an ineligible branch costs no worktree or leak check on a sweep', async () => {
  const counts = { checkLeak: 0, numstat: 0, addDetached: 0 };
  const wrap = (b) => {
    const o = { ...b };
    for (const k of Object.keys(counts)) o[k] = (...a) => { counts[k]++; return b[k](...a); };
    return o;
  };
  const w = world({ outcome: 'handed-back', wrap });
  try {
    await w.triage.sweep();
    await w.triage.sweep();
    assert.deepEqual(counts, { checkLeak: 0, numstat: 0, addDetached: 0 });
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 0);
  } finally { w.cleanup(); }
});

test('a branch that fails before its row is claimed is reported once, not on every sweep', async () => {
  const w = world({ wrap: (b) => ({ ...b, diffText: async () => { throw new Error('diff over the buffer'); } }) });
  const errors = [];
  w.triage.events.on('error', (e) => errors.push(e));
  try {
    await w.triage.sweep();
    await w.triage.sweep();
    await w.triage.sweep();
    assert.equal(errors.length, 1, 'visible once, then quiet');
    assert.equal(errors[0].branch, w.branch);
    assert.match(errors[0].message, /diff over the buffer/);
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 0);
  } finally { w.cleanup(); }
});

test('a branch that fails again on a new tip is reported again', async () => {
  const w = world({ wrap: (b) => ({ ...b, diffText: async () => { throw new Error('diff over the buffer'); } }) });
  const errors = [];
  w.triage.events.on('error', (e) => errors.push(e));
  try {
    await w.triage.sweep();
    g(w.dir, 'checkout', '-q', w.branch);
    writeFileSync(join(w.dir, 'more.txt'), 'x\n'); g(w.dir, 'add', 'more.txt'); g(w.dir, 'commit', '-q', '-m', 'more');
    g(w.dir, 'checkout', '-q', 'main');
    w.closeRun(g(w.dir, 'rev-parse', w.branch).trim(), '2026-12-03T00:00:00.000Z');
    await w.triage.sweep();
    await w.triage.sweep();
    assert.equal(errors.length, 2);
  } finally { w.cleanup(); }
});

test('a sweep lists a project\'s branches only when a ref has changed since the last full pass', async () => {
  let lists = 0;
  const w = world({ wrap: (b) => ({ ...b, list: (...a) => { lists++; return b.list(...a); } }) });
  try {
    const p = w.triage.sweep();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    await w.triage.sweep(); // every listed branch has its row: this pass is remembered
    lists = 0;
    await w.triage.sweep();
    await w.triage.sweep();
    assert.equal(lists, 0, 'no ref moved: no listing');
    branchWithCommit(w.dir, 'scheduler/other--sp-9', 'o.txt', 'feat: o (sp-9)');
    await w.triage.sweep();
    assert.ok(lists >= 1, 'a new branch is a ref change: listed again');
  } finally { w.cleanup(); }
});

test('a bead that closes again on a new tip gets its own row', async () => {
  const w = world();
  try {
    let p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    g(w.dir, 'checkout', '-q', w.branch);
    writeFileSync(join(w.dir, 'more.txt'), 'more\n'); g(w.dir, 'add', 'more.txt'); g(w.dir, 'commit', '-q', '-m', 'feat: more (sp-1)');
    g(w.dir, 'checkout', '-q', 'main');
    const tip2 = g(w.dir, 'rev-parse', w.branch).trim();
    w.closeRun(tip2, '2026-12-03T00:00:00.000Z');
    p = w.settle();
    await waitFor(() => w.runner.starts.length === 2);
    w.runner.finish('rv-2', 'ok', w.vote({ tipSha: tip2 }));
    await p;
    const rows = listTriage(w.db, { projectId: w.project.id });
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.tipSha).sort(), [w.tip, tip2].sort());
    assert.ok(rows.every((r) => r.voteSource === 'reviewer'));
  } finally { w.cleanup(); }
});

test('the reviewer reads the bead text kept at launch, not what bd says now', async () => {
  const w = world();
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    const { prompt } = w.runner.starts[0].job.params;
    assert.match(prompt, /SPEC-DESC/);
    assert.doesNotMatch(prompt, /BD-NOW-DESC/);
    assert.ok(prompt.includes('gate command is `npm test`'), 'the prompt names the project gate command');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
  } finally { w.cleanup(); }
});

test('the prompt names the gate command the run was launched with', async () => {
  const w = world();
  try {
    updateJob(w.db, w.beadJob.id, { params: { ...getJob(w.db, w.beadJob.id).params, _gates: 'make check' } });
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    const { prompt } = w.runner.starts[0].job.params;
    assert.ok(prompt.includes('gate command is `make check`'));
    assert.equal(prompt.includes('gate command is `npm test`'), false);
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
  } finally { w.cleanup(); }
});

test('a reviewer run that is dropped from the queue ends the review', { timeout: SLOW_MAC }, async () => {
  const w = world({ runOpts: { queue: true }, triageOpts: { reviewWaitMs: 30 } });
  try {
    const two = addBead(w, 'sp-2');
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1, 'reviewer start');
    w.db.prepare("DELETE FROM runs WHERE id = 'rv-1'").run();
    w.runner.events.emit('change');
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.state, 'done'); assert.equal(row.vote, 'full'); assert.equal(row.voteSource, 'fallback');
    assert.equal(w.runner.events.listenerCount('change'), 0);
    const q = w.triage.triageBranch(w.project.id, two.branch);
    await waitFor(() => w.runner.starts.length === 2, 'second branch is triaged');
    w.db.prepare("UPDATE runs SET status = 'skipped' WHERE id = 'rv-2'").run();
    w.runner.events.emit('change');
    await q;
    assert.equal(latestTriage(w.db, w.project.id, two.branch).voteSource, 'fallback');
  } finally { w.cleanup(); }
});

test('the reviewer is told what LaunchBox saw of the gate command', async () => {
  const w = world();
  try {
    w.closeRun(w.tip, '2026-12-03T00:00:00.000Z', 'closed', { gates: { calls: 3, lastFailed: true } });
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1);
    const { prompt } = w.runner.starts[0].job.params;
    assert.ok(prompt.includes('LaunchBox saw that command run 3 time(s); the last one ended with an error.'));
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
  } finally { w.cleanup(); }
});

// A second closed bead (id) with its own branch in the same project.
function addBead(w, id) {
  const branch = branchFor(w.project, id);
  branchWithCommit(w.dir, branch, `${id}.txt`, `feat: ${id}`);
  const tip = g(w.dir, 'rev-parse', branch).trim();
  const job = createJob(w.db, {
    name: `demo: ${id}`, type: 'claude', cwd: tmpdir(), enabled: false, schedule: { type: 'once', at: ONSINCE },
    params: { prompt: 'x', _projectId: w.project.id, _beadId: id, _beadSpec: { title: id, description: 'd', acceptance: 'a', notesLen: 0 } },
  });
  const run = insertRun(w.db, { jobId: job.id, status: 'success', trigger: 'manual' });
  updateRun(w.db, run.id, { status: 'success', finishedAt: '2026-12-02T00:00:00.000Z', beadOutcome: 'closed', meta: JSON.stringify({ endTip: tip }) });
  return { branch, tip };
}

test('a reviewer run that ends before start returns is recorded, not waited for', { timeout: 10_000 }, async () => {
  const w = world({ runOpts: { endAtStart: 'fail' } });
  try {
    await w.settle();
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.state, 'done'); assert.equal(row.vote, 'full'); assert.equal(row.voteSource, 'fallback');
    assert.match(row.reasons.join(' '), /ended fail/);
  } finally { w.cleanup(); }
});

test('a reviewer run that never reports back times out and frees the project', { timeout: SLOW_MAC }, async () => {
  const w = world({ triageOpts: { reviewWaitMs: 30 } });
  try {
    const two = addBead(w, 'sp-2');
    await w.settle();
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.state, 'done'); assert.equal(row.voteSource, 'fallback');
    assert.match(row.reasons.join(' '), /timed out/);
    assert.equal(w.runner.events.listenerCount('done:rv-1'), 0, 'the done listener is removed');
    const p = w.triage.triageBranch(w.project.id, two.branch);
    await waitFor(() => w.runner.starts.length === 2, 'second reviewer');
    w.runner.finish('rv-2', 'ok', w.vote({ tipSha: two.tip }));
    await p;
    assert.equal(latestTriage(w.db, w.project.id, two.branch).voteSource, 'reviewer');
  } finally { w.cleanup(); }
});

test('a reviewer that waits in the queue is not timed out while it waits', { timeout: SLOW_MAC }, async () => {
  const w = world({ runOpts: { queue: true }, triageOpts: { reviewWaitMs: 30 } });
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1, 'reviewer start');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(latestTriage(w.db, w.project.id, w.branch).state, 'triaging', 'still waiting, not timed out');
    assert.ok(readdirSync(w.root).some((n) => n.startsWith('triage--')), 'the worktree still exists');
    w.db.prepare("UPDATE runs SET status = 'running' WHERE id = 'rv-1'").run();
    w.runner.events.emit('change');
    w.runner.finish('rv-1', 'ok', w.vote());
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.state, 'done'); assert.equal(row.voteSource, 'reviewer');
    assert.equal(w.runner.events.listenerCount('change'), 0, 'the change listener is removed');
    assert.equal(w.runner.events.listenerCount('done:rv-1'), 0);
  } finally { w.cleanup(); }
});

test('a reviewer that starts running after queueing is still timed out when it never reports', { timeout: SLOW_MAC }, async () => {
  const w = world({ runOpts: { queue: true }, triageOpts: { reviewWaitMs: 30 } });
  try {
    const p = w.settle();
    await waitFor(() => w.runner.starts.length === 1, 'reviewer start');
    w.db.prepare("UPDATE runs SET status = 'running' WHERE id = 'rv-1'").run();
    w.runner.events.emit('change');
    await p;
    const row = latestTriage(w.db, w.project.id, w.branch);
    assert.equal(row.voteSource, 'fallback');
    assert.match(row.reasons.join(' '), /timed out/);
    assert.equal(w.runner.events.listenerCount('change'), 0);
  } finally { w.cleanup(); }
});

test('one project reviews one branch at a time', { timeout: SLOW_MAC }, async () => {
  const w = world();
  try {
    const two = addBead(w, 'sp-2');
    const a = w.triage.triageBranch(w.project.id, w.branch);
    const b = w.triage.triageBranch(w.project.id, two.branch);
    await waitFor(() => w.runner.starts.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(w.runner.starts.length, 1);
    w.runner.finish('rv-1', 'ok', w.vote());
    await waitFor(() => w.runner.starts.length === 2, 'second reviewer after the first');
    w.runner.finish('rv-2', 'ok', w.vote({ tipSha: two.tip }));
    await Promise.all([a, b]);
    assert.equal(listTriage(w.db, { projectId: w.project.id }).length, 2);
  } finally { w.cleanup(); }
});
