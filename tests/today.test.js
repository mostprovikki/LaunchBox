// claude-scheduler-6ei.2: lib/today.js — the rules behind GET /api/v2/today, as
// pure functions. Spec: docs/design/v3/README.md section 2.
import test from 'node:test';
import assert from 'node:assert/strict';
import { sinceSummary, nextSummary, needsList, failedJobRuns, DEFAULT_SINCE_MS } from '../lib/today.js';

const NOW = Date.parse('2026-12-28T06:00:00.000Z');
const ago = (h) => new Date(NOW - h * 3600_000).toISOString();
const FROM = ago(8);

let seq = 0;
const run = (jobId, endedH, o = {}) => ({
  id: `r${++seq}`, jobId, status: 'ok', beadOutcome: null,
  createdAt: ago(endedH + 0.1), startedAt: ago(endedH + 0.1), finishedAt: ago(endedH), ...o,
});
const beadJob = (id, beadId, projectId = 'p1') => ({ id, name: `alpha: ${beadId}`, cwd: '/wt', params: { _beadId: beadId, _projectId: projectId } });
const job = (id, o = {}) => ({ id, name: `job ${id}`, cwd: '/code/alpha', params: {}, ...o });
const PROJECTS = [{ id: 'p1', name: 'alpha', path: '/code/alpha' }, { id: 'p2', name: 'alpha-two', path: '/code/alpha-two' }];
const since = (o) => sinceSummary({ projects: PROJECTS, from: FROM, now: NOW, titleOf: (p, b) => `Title of ${b}`, ...o });

// --- since ---------------------------------------------------------------------
test('33 runs of one bead are one group with 33 tries', () => {
  const runs = Array.from({ length: 33 }, (_, i) => run('j1', 7 - i * 0.2, { status: 'fail', beadOutcome: 'handed-back' }));
  const out = since({ runs, jobs: [beadJob('j1', 'al-1')] });
  assert.deepEqual(out.counts, { finished: 0, failed: 0, handedBack: 1, notRun: 0 });
  assert.deepEqual(out.groups, [{
    kind: 'bead', title: 'Title of al-1', projectName: 'alpha', beadId: 'al-1', jobId: 'j1',
    runId: runs[32].id, outcome: 'handedBack', tries: 33, at: runs[32].finishedAt,
  }]);
  assert.equal(out.from, FROM);
});

test('a bead counts by its latest outcome, across job rows and whatever order the runs come in', () => {
  const runs = [
    run('j2', 1, { beadOutcome: 'closed' }),
    run('j1', 3, { status: 'fail', beadOutcome: 'handed-back' }),
  ];
  const out = since({ runs, jobs: [beadJob('j1', 'al-1'), beadJob('j2', 'al-1')] });
  assert.deepEqual(out.counts, { finished: 1, failed: 0, handedBack: 0, notRun: 0 });
  assert.equal(out.groups[0].tries, 2);
  assert.equal(out.groups[0].runId, runs[0].id);
});

test('the same bead id in two projects is two groups', () => {
  const runs = [run('j1', 1, { beadOutcome: 'closed' }), run('j2', 2, { beadOutcome: 'closed' })];
  const out = since({ runs, jobs: [beadJob('j1', 'x-1', 'p1'), beadJob('j2', 'x-1', 'p2')] });
  assert.deepEqual(out.groups.map((g) => g.projectName), ['alpha', 'alpha-two']);
});

test('each outcome lands in its count: stranded is handed back, killed and stopped did not run', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => job(id));
  const runs = [
    run('a', 1), run('b', 2, { status: 'fail' }), run('c', 3, { status: 'timeout' }),
    run('d', 4, { status: 'killed' }), run('e', 5, { status: 'stopped' }), run('f', 6, { status: 'skipped', startedAt: null }),
    run('g', 7, { beadOutcome: 'stranded' }),
  ];
  const out = since({ runs, jobs: [...jobs, beadJob('g', 'al-9')] });
  assert.deepEqual(out.counts, { finished: 1, failed: 2, handedBack: 1, notRun: 3 });
  assert.deepEqual(out.groups.map((g) => g.jobId), ['a', 'b', 'c', 'd', 'e', 'f', 'g'], 'newest first');
  assert.equal(out.groups[0].kind, 'job');
  assert.equal(out.groups[0].title, 'job a');
  assert.equal(out.groups[0].beadId, null);
});

test('a skipped start is not a try and does not hide the real outcome before it', () => {
  const runs = [run('j1', 3, { status: 'fail', beadOutcome: 'handed-back' }), run('j1', 1, { status: 'skipped' })];
  const [g] = since({ runs, jobs: [beadJob('j1', 'al-1')] }).groups;
  assert.equal(g.outcome, 'handedBack');
  assert.equal(g.tries, 1);
  assert.equal(g.runId, runs[0].id);
});

test('only what ended after the visit counts; a run still going does not', () => {
  const runs = [
    run('a', 9), // ended before the visit
    run('b', 7, { startedAt: ago(9) }), // began before it, ended after: news
    run('c', 1, { status: 'running', finishedAt: null }),
  ];
  assert.deepEqual(since({ runs, jobs: [job('a'), job('b'), job('c')] }).groups.map((g) => g.jobId), ['b']);
});

test('with no earlier visit the window is 10 hours, and from says null', () => {
  assert.equal(DEFAULT_SINCE_MS, 10 * 3600_000);
  const runs = [run('a', 9.5), run('b', 10.5)];
  const out = since({ runs, jobs: [job('a'), job('b')], from: null });
  assert.equal(out.from, null);
  assert.deepEqual(out.groups.map((g) => g.jobId), ['a']);
});

test('merge-triage reviewer runs are LaunchBox itself, not something that happened', () => {
  const triage = job('t', { params: { _kind: 'triage', _projectId: 'p1' } });
  const runs = [run('t', 1, { status: 'fail' })];
  assert.deepEqual(since({ runs, jobs: [triage] }).groups, []);
  assert.deepEqual(failedJobRuns({ runs, jobs: [triage] }), []);
});

test('a job names the project its folder is in, never one that only shares a prefix', () => {
  const jobs = [job('a', { cwd: '/code/alpha/web' }), job('b', { cwd: '/code/alpha-two' }), job('c', { cwd: '/code/alphabet' })];
  const out = since({ runs: [run('a', 1), run('b', 2), run('c', 3)], jobs });
  assert.deepEqual(out.groups.map((g) => g.projectName), ['alpha', 'alpha-two', null]);
});

// --- failed jobs -----------------------------------------------------------------
test('a job has failed when its latest finished run failed or timed out', () => {
  const jobs = ['fixed', 'broke', 'slow', 'skip', 'going'].map((id) => job(id));
  const runs = [
    run('fixed', 5, { status: 'fail' }), run('fixed', 2),
    run('broke', 5), run('broke', 2, { status: 'fail' }),
    run('slow', 2, { status: 'timeout' }),
    run('skip', 5, { status: 'fail' }), run('skip', 1, { status: 'skipped' }),
    run('going', 5, { status: 'fail' }), run('going', 0, { status: 'running', finishedAt: null }),
  ];
  const got = failedJobRuns({ jobs: [...jobs, beadJob('bead', 'al-1')], runs: [...runs, run('bead', 1, { status: 'fail' })] });
  assert.deepEqual(got.map((f) => f.job.id), ['broke', 'slow', 'skip', 'going'], 'a bead run is a hand-back, not a failed job');
});

// --- next ------------------------------------------------------------------------
const ready = (o = {}) => ({ state: 'active', heldAt: null, enabled: true, autoLabel: 'auto', count: 0, ids: null, leased: [], capped: [], ...o });

test('next: the fires of the overview, the ready beads, and how many start by themselves', () => {
  const fires = [{ jobId: 'a' }];
  const out = nextSummary({
    overviewNext24h: { fires, beyond: [{ jobId: 'z' }] },
    readyByProject: [
      ready({ count: 4, ids: ['a', 'b', 'c', 'd'], leased: ['a'], capped: ['b'] }), // 3 ready, 2 start
      ready({ count: 2, ids: ['e', 'f'], heldAt: ago(1) }), // ready, but held
      ready({ count: 5 }), // not polled since the restart: the stored count
      ready({ count: 1, state: 'paused' }),
      ready({ count: null }),
    ],
    pause: { mode: 'off', until: null }, budget: null,
  });
  assert.deepEqual(out, { fires, readyBeads: 11, startsWhenRoom: 7, blockedBy: null });
});

test('next: blockedBy names the pause and the budget reason', () => {
  const reason = { code: 'reserve', windowLabel: '5h', usedPct: 90 };
  const base = { overviewNext24h: { fires: [] }, readyByProject: [] };
  assert.deepEqual(nextSummary({ ...base, pause: { mode: 'hold', until: ago(-1) }, budget: null }).blockedBy,
    { pause: { mode: 'hold', until: ago(-1) }, budget: null });
  assert.deepEqual(nextSummary({ ...base, pause: null, budget: reason }).blockedBy, { pause: null, budget: reason });
});

// --- needs -----------------------------------------------------------------------
const proj = (o = {}) => ({ id: 'p1', name: 'alpha', state: 'active', heldAt: null, enabled: true, autoLabel: 'auto', readyIds: null, lastError: null, ...o });
const back = (beadId, h, o = {}) => ({
  kind: 'handed-back', projectId: 'p1', projectName: 'alpha', beadId, title: beadId, runId: `run-${beadId}`,
  finishedAt: ago(h), status: 'fail', reason: 'why', capped: false, until: null, ...o,
});
const wait = (beadId, h, o = {}) => ({
  projectId: 'p1', projectName: 'alpha', branch: `scheduler/a--${beadId}`, beadId, title: beadId, ahead: 1, behind: 0,
  tipSubject: 'feat: x', snapshotTip: false, triage: null, gates: 'passed', at: h === null ? null : ago(h), ...o,
});
const needs = ({ waiting = [], handedBack = [], failedRuns = [], projects = [proj()], dismissed } = {}) =>
  needsList({ inbox: { waiting, handedBack }, failedRuns, projects, dismissed });

test('needs: a branch that changes LaunchBox’s own pages or code is never just "ready to merge"', () => {
  const kind = (o) => needs({ waiting: [wait('al-1', 1, o)] }).items[0].kind;
  assert.equal(kind({ live: ['public/v3/ui.js'] }), 'look-closer');
  assert.equal(kind({ live: [] }), 'ready-to-merge');
  assert.equal(kind({ live: ['public/v3/ui.js'], gates: 'failed' }), 'checks-failed');
});

test('needs: every kind, in the order of the README', () => {
  const ask = { waitsForOk: true };
  const out = needs({
    waiting: [
      wait('w-wip', 1, { snapshotTip: true }), wait('w-none', 2, { gates: 'none' }), wait('w-red', 3, { gates: 'failed' }),
      wait('w-behind', 4, { behind: 2 }), wait('w-ask', 5, { triage: ask }), wait('w-ok', 6),
    ],
    handedBack: [back('b-retry', 1), back('b-stuck', 2, { kind: 'stranded' }), back('b-capped', 3, { capped: true })],
    failedRuns: [{ job: job('j1'), run: run('j1', 1, { status: 'fail' }) }, { job: job('j2'), run: run('j2', 2, { status: 'timeout' }) }],
    projects: [proj(), proj({ id: 'p2', name: 'beta', state: 'error', lastError: 'bad file' })],
  });
  assert.deepEqual(out.items.map((i) => i.kind), [
    'waits-for-you', 'stuck', 'project-error', 'ready-to-merge', 'look-closer', 'timed-out', 'failed', 'handed-back',
    'behind-main', 'checks-failed', 'no-checks', 'unfinished',
  ]);
  assert.equal(out.count, 12);
});

test('needs: the oldest comes first inside a group; an unknown age comes last', () => {
  const out = needs({ waiting: [wait('new', 1), wait('unknown', null), wait('old', 9)] });
  assert.deepEqual(out.items.map((i) => i.beadId), ['old', 'new', 'unknown']);
});

test('needs: a rescued tip is unfinished even when an old note says the gates passed', () => {
  const [i] = needs({ waiting: [wait('a', 1, { snapshotTip: true, gates: 'passed' })] }).items;
  assert.equal(i.kind, 'unfinished');
});

test('needs: a branch whose gates are not known is never ready to merge', () => {
  const [i] = needs({ waiting: [wait('a', 1, { gates: null })] }).items;
  assert.equal(i.kind, 'no-checks');
  assert.equal(i.gates, null, 'the page can tell "did not say" from "no gates"');
});

test('willRetry: true only when something will pick the bead up', () => {
  const retry = (item, project) => {
    const [i] = needs({ handedBack: [back('a', 1, item)], projects: project ? [project] : [] }).items;
    assert.equal(i.kind, i.willRetry ? 'handed-back' : item?.kind === 'stranded' ? 'stuck' : 'waits-for-you');
    return i.willRetry;
  };
  assert.equal(retry({}, proj()), true);
  assert.equal(retry({}, proj({ readyIds: new Set(['a']) })), true);
  assert.equal(retry({ capped: true }, proj()), false, 'the cap is reached');
  assert.equal(retry({ kind: 'stranded' }, proj()), false, 'stranded is never offered again');
  for (const state of ['pending', 'paused', 'error']) assert.equal(retry({}, proj({ state })), false, state);
  assert.equal(retry({}, proj({ heldAt: ago(1) })), false, 'held');
  assert.equal(retry({}, proj({ readyIds: new Set(['b']) })), false, 'the bead lost the auto label');
  assert.equal(retry({}, proj({ autoLabel: '' })), false, 'the project declares no auto label');
  assert.equal(retry({}, proj({ enabled: false })), false, 'switched off in its own file');
  assert.equal(retry({}, null), false, 'the project is gone');
});

test('needs: a bead with a branch and a hand-back is one row, and says if it is retried', () => {
  const handedBack = { kind: 'handed-back', runId: 'r', finishedAt: ago(1), capped: true, until: null };
  const out = needs({ waiting: [wait('a', 1, { handedBack, snapshotTip: true })] });
  assert.equal(out.count, 1);
  assert.equal(out.items[0].handedBack.willRetry, false);
});

test('needs: a dismissed failure is gone; another one stays', () => {
  const [a, b] = [run('j1', 1, { status: 'fail' }), run('j2', 2, { status: 'fail' })];
  const failedRuns = [{ job: job('j1'), run: a }, { job: job('j2'), run: b }];
  assert.equal(needs({ failedRuns }).count, 2, 'nothing is dismissed by default');
  assert.deepEqual(needs({ failedRuns, dismissed: new Set([a.id]) }).items.map((i) => i.runId), [b.id]);
});
