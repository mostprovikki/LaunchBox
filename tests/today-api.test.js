// claude-scheduler-6ei.2: GET /api/v2/today — the one feed of the v3 Today page:
// what happened since the last visit, what starts next, what needs the owner.
// The pure rules are in tests/today.test.js; here: the wiring, and that moving
// the next-24-hours code into lib/today.js left GET /api/v2/overview as it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { tmpData, extensions, fakeSpawn } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb, createJob, insertRun, updateRun, createProject, setProjectHold, setSetting, acquireLease } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createPauseController } from '../lib/pause.js';
import { createBudgetPolicy } from '../lib/budget.js';
import { parseBeadId } from '../lib/branches.js';
import { createApp } from '../server.js';

const H = 3600_000;
const iso = (ms) => new Date(ms).toISOString();

// lib/branches.js's own git behaviour is covered by tests/branches.test.js.
function fakeBranches(byPath = {}) {
  return {
    list: async (path) => {
      const rows = byPath[path] ?? [];
      if (rows instanceof Error) throw rows;
      return rows.map((r) => ({
        beadId: parseBeadId(r.branch), ahead: 1, behind: 0, shortstat: '1 file changed',
        tipSha: 'abc1234', tipSubject: 'feat: x', snapshotTip: false, ...r,
      }));
    },
  };
}

async function boot(t, { snap = null, branches = fakeBranches(), projects = null, beads = null } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const usage = {
    events: new EventEmitter(), snapshot: () => snap, window: (n) => snap?.windows?.[n] ?? null,
    status: () => ({ running: false, pollSec: 180, nextPollAt: null }), refresh: async () => snap,
  };
  const budget = createBudgetPolicy({ db, usage });
  const runner = createRunner({ db, extensions, spawnFn: fakeSpawn(), notifyFn: () => {}, usage });
  const pause = createPauseController({ db, runner });
  const scheduler = createScheduler({ db, runner, usage, pause });
  const token = ensureToken();
  const app = createApp({ db, runner, scheduler, extensions, awake: null, usage, budget, pause, projects, beads, branches, token });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const get = async (path, headers = { Authorization: `Bearer ${token}` }) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const post = async (path, headers = { Authorization: `Bearer ${token}` }) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}',
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { db, pause, get, post };
}

const usageAt = (percent) => {
  const at = iso(Date.now());
  const resetsAt = iso(Date.now() + 3 * H);
  return {
    capturedAt: at, checkedAt: at, ok: true, error: null, stale: false, available: true, subscriptionType: 'max',
    windows: { five_hour: { percent, resetsAt }, seven_day: { percent: 10, resetsAt } }, buckets: [],
  };
};

const plainJob = (db, o = {}) => createJob(db, {
  name: 'plain', type: 'command', cwd: '/w', params: { command: 'true' }, enabled: false,
  schedule: { type: 'once', at: '2020-01-01T00:00:00.000Z' }, ...o,
});

const register = (db, name, o = {}) => createProject(db, { name, path: `/repo/${name}`, state: 'active', config: { autoLabel: 'auto' }, ...o });
const beadJob = (db, p, beadId) => createJob(db, {
  name: `${p.name}: ${beadId}`, type: 'claude', cwd: '/wt', schedule: '@manual', enabled: false,
  params: { prompt: 'x', _beadId: beadId, _projectId: p.id, _beadTitle: `Title of ${beadId}` },
});
function ended(db, job, hoursAgo, o = {}) {
  const run = insertRun(db, { jobId: job.id, status: 'running', trigger: 'beads' });
  return updateRun(db, run.id, { status: 'ok', finishedAt: iso(Date.now() - hoursAgo * H), ...o });
}
const handedBack = { status: 'fail', beadOutcome: 'handed-back' };
const branchOf = (beadId, o = {}) => ({ branch: `scheduler/repo-abc--${beadId}`, ...o });
// The two engine reads the route makes: the poller's snapshot, and one bead's notes.
const poller = (ready = {}) => ({
  readyIdsFor: (id) => (ready[id] ? new Set(ready[id]) : null),
  readyFor: (id) => ({ count: ready[id]?.length ?? null, at: null }),
});

test('GET /api/v2/today is refused without the token, and is 501 with no branches engine', async (t) => {
  const { get } = await boot(t);
  assert.equal((await get('/api/v2/today', {})).status, 401);
  assert.equal((await get('/api/v2/today')).status, 200);
  const none = await boot(t, { branches: null });
  assert.equal((await none.get('/api/v2/today')).status, 501, 'never a silently short list');
});

test('nothing at all: the whole shape, with zeros', async (t) => {
  const { get } = await boot(t);
  const { body } = await get('/api/v2/today');
  assert.ok(!Number.isNaN(Date.parse(body.asOf)));
  assert.deepEqual({ ...body, asOf: null }, {
    asOf: null,
    since: { from: null, counts: { finished: 0, failed: 0, handedBack: 0, notRun: 0 }, groups: [] },
    next: { fires: [], readyBeads: 0, startsWhenRoom: 0, blockedBy: null },
    needs: { count: 0, items: [] },
    errors: [],
  });
});

test('since: 33 handed-back runs of one bead are one group with 33 tries, from the previous visit', async (t) => {
  const { db, get } = await boot(t);
  const p = register(db, 'alpha');
  const job = beadJob(db, p, 'al-1');
  for (let i = 33; i > 0; i--) ended(db, job, i * 0.5, handedBack);
  const from = iso(Date.now() - 20 * H);
  setSetting(db, 'prevVisitAt', from);
  const { since } = (await get('/api/v2/today')).body;
  assert.equal(since.from, from);
  assert.deepEqual(since.counts, { finished: 0, failed: 0, handedBack: 1, notRun: 0 });
  assert.equal(since.groups.length, 1);
  assert.equal(since.groups[0].tries, 33);
  assert.equal(since.groups[0].title, 'Title of al-1');
  assert.equal(since.groups[0].projectName, 'alpha');
});

test('since: with no visit recorded only the last 10 hours count, and from is null', async (t) => {
  const { db, get } = await boot(t);
  ended(db, plainJob(db, { name: 'recent' }), 9);
  ended(db, plainJob(db, { name: 'old' }), 11);
  const { since } = (await get('/api/v2/today')).body;
  assert.equal(since.from, null);
  assert.deepEqual(since.groups.map((g) => g.title), ['recent']);
});

test('a project git cannot read is in errors, and the rest still answers', async (t) => {
  const branches = fakeBranches({ '/repo/alpha': new Error('not a git repo'), '/repo/beta': [branchOf('be-1')] });
  const { db, get } = await boot(t, { branches });
  const a = register(db, 'alpha');
  register(db, 'beta');
  const { status, body } = await get('/api/v2/today');
  assert.equal(status, 200);
  assert.deepEqual(body.errors, [{ projectId: a.id, projectName: 'alpha', error: 'not a git repo' }]);
  assert.deepEqual(body.needs.items.map((i) => i.beadId), ['be-1']);
});

test('needs: a failed job and a stopped project are in it, though the inbox has neither', async (t) => {
  const { db, get } = await boot(t);
  register(db, 'alpha', { state: 'error', lastError: 'bad file' });
  const broken = plainJob(db, { name: 'broken', cwd: '/repo/alpha' });
  ended(db, broken, 30);
  const bad = ended(db, broken, 20, { status: 'fail', exitCode: 2 });
  const fixed = plainJob(db, { name: 'fixed' });
  ended(db, fixed, 3, { status: 'fail' });
  ended(db, fixed, 2);
  const { needs } = (await get('/api/v2/today')).body;
  assert.equal(needs.count, 2);
  assert.deepEqual(needs.items.map((i) => [i.kind, i.title]), [['project-error', 'alpha'], ['failed', 'broken']]);
  assert.equal(needs.items[0].error, 'bad file');
  assert.equal(needs.items[1].runId, bad.id);
  assert.equal(needs.items[1].exitCode, 2);
  assert.equal(needs.items[1].projectName, 'alpha');
  assert.equal((await get('/api/v2/inbox')).body.count, 0, 'the inbox answer did not change');
});

test('needs: willRetry is false at the cap, in a held or inactive project, and with no auto label', async (t) => {
  const { db, get } = await boot(t);
  const on = register(db, 'on');
  const held = register(db, 'held');
  setProjectHold(db, held.id, iso(Date.now()));
  const off = register(db, 'off', { state: 'paused' });
  const bare = register(db, 'bare', { config: {} });
  const capped = beadJob(db, on, 'capped');
  for (const h of [3, 2, 1]) ended(db, capped, h, handedBack);
  for (const [p, id] of [[on, 'again'], [held, 'held'], [off, 'off'], [bare, 'bare']]) ended(db, beadJob(db, p, id), 1, handedBack);
  const { items } = (await get('/api/v2/today')).body.needs;
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.beadId, i.willRetry])), {
    capped: false, again: true, held: false, off: false, bare: false,
  });
});

test('needs: the gates verdict comes from the bead note, is read once per tip, and an unreadable bead is not mergeable', async (t) => {
  const reads = [];
  const beads = {
    getMany: async (project, ids) => {
      reads.push(ids);
      if (project.name === 'beta') throw new Error('database busy');
      return ids.map((id) => ({ id, notes: id === 'al-1' ? 'run: gates passed — branch x' : 'run: gates failed — branch x' }));
    },
  };
  const branches = fakeBranches({ '/repo/alpha': [branchOf('al-1'), branchOf('al-2')], '/repo/beta': [branchOf('be-1'), branchOf('be-2')] });
  const { db, get } = await boot(t, { branches, beads, projects: poller() });
  const p = register(db, 'alpha');
  register(db, 'beta');
  const run = ended(db, beadJob(db, p, 'al-1'), 2, { beadOutcome: 'closed' });
  const kinds = async () => Object.fromEntries((await get('/api/v2/today')).body.needs.items.map((i) => [i.beadId, i]));
  const first = await kinds();
  assert.equal(first['al-1'].kind, 'ready-to-merge');
  assert.equal(first['al-1'].at, run.finishedAt);
  assert.equal(first['al-2'].kind, 'checks-failed');
  for (const id of ['be-1', 'be-2']) {
    assert.equal(first[id].kind, 'no-checks');
    assert.equal(first[id].gatesError, 'database busy');
  }
  assert.deepEqual([...reads].sort(), [['al-1', 'al-2'], ['be-1', 'be-2']], 'one call for a project, however many branches wait');
  reads.length = 0;
  assert.equal((await kinds())['al-1'].kind, 'ready-to-merge');
  assert.deepEqual(reads, [['be-1', 'be-2']], 'a verdict is remembered; a failed read is tried again');
  reads.length = 0;
  ended(db, beadJob(db, p, 'al-1'), 1, { beadOutcome: 'closed' });
  await kinds();
  assert.deepEqual(reads.filter(([id]) => id.startsWith('al')), [['al-1']], 'a new run of the bead is read afresh, and only that bead');
});

test('next: the fires of the overview, beads that start by themselves, and what blocks them', async (t) => {
  const ready = {};
  const { db, pause, get } = await boot(t, { snap: usageAt(99), projects: poller(ready) });
  const a = register(db, 'alpha');
  const b = register(db, 'beta');
  setProjectHold(db, b.id, iso(Date.now()));
  ready[a.id] = ['al-1', 'al-2', 'al-3'];
  ready[b.id] = ['be-1'];
  acquireLease(db, { projectId: a.id, beadId: 'al-1' });
  const capped = beadJob(db, a, 'al-2');
  for (const h of [3, 2, 1]) ended(db, capped, h, handedBack);
  plainJob(db, { name: 'soon', enabled: true, schedule: { type: 'once', at: iso(Date.now() + 2 * H) } });
  plainJob(db, { name: 'far', enabled: true, schedule: { type: 'once', at: iso(Date.now() + 72 * H) } });
  pause.set({ mode: 'hold', minutes: 60 });
  const { next } = (await get('/api/v2/today')).body;
  assert.deepEqual(next.fires, (await get('/api/v2/overview')).body.next24h.fires);
  assert.deepEqual(next.fires.map((f) => f.jobName), ['soon']);
  assert.equal(next.readyBeads, 3, 'al-1 runs already');
  assert.equal(next.startsWhenRoom, 1, 'al-2 is at the cap, be-1 is held');
  assert.equal(next.blockedBy.pause.mode, 'hold');
  assert.equal(next.blockedBy.pause.until, pause.status().until);
  assert.equal(next.blockedBy.budget.code, 'reserve');
});

// --- dismiss a failed run (claude-scheduler-6ei.3) ---------------------------
const dismissPath = (id) => `/api/v2/runs/${id}/dismiss`;
const dismissedRows = (db) => db.prepare(`SELECT key, value FROM settings WHERE key LIKE 'dismissed:%'`).all();

test('a dismissed failure leaves the list and a newer one comes back', async (t) => {
  const { db, get, post } = await boot(t);
  const job = plainJob(db, { name: 'broken' });
  const other = ended(db, plainJob(db, { name: 'other' }), 6, { status: 'fail' });
  const first = ended(db, job, 5, { status: 'fail' });
  const needs = async () => (await get('/api/v2/today')).body.needs;
  assert.deepEqual((await needs()).items.map((i) => i.runId), [other.id, first.id]);

  const { status, body } = await post(dismissPath(first.id));
  assert.equal(status, 200);
  assert.ok(!Number.isNaN(Date.parse(body.at)));
  assert.deepEqual(body, { ok: true, runId: first.id, at: body.at });
  const after = await needs();
  assert.deepEqual(after.items.map((i) => i.runId), [other.id], 'only the dismissed run is gone');
  assert.equal(after.count, 1);

  const second = ended(db, job, 1, { status: 'timeout' });
  assert.deepEqual((await needs()).items.map((i) => [i.kind, i.runId]), [['failed', other.id], ['timed-out', second.id]]);
  assert.equal((await post(dismissPath(second.id))).status, 200, 'a timeout can be dismissed too');
  assert.deepEqual((await needs()).items.map((i) => i.runId), [other.id]);
  assert.deepEqual((await get('/api/v2/overview')).body.attention.items.map((i) => i.id), [second.id], 'the overview still lists it');
});

test('dismissing the same run twice answers the same, with the first time', async (t) => {
  const { db, post } = await boot(t);
  const run = ended(db, plainJob(db), 1, { status: 'fail' });
  assert.equal((await post(dismissPath(run.id))).status, 200);
  const rows = dismissedRows(db);
  assert.equal(rows.length, 1);
  const at = '2026-01-02T03:04:05.000Z'; // so a second write would show
  setSetting(db, rows[0].key, JSON.stringify({ at }));
  assert.deepEqual(await post(dismissPath(run.id)), { status: 200, body: { ok: true, runId: run.id, at } });
  assert.equal(dismissedRows(db).length, 1);
});

test('dismiss refuses no token, a bad id, an unknown run and a run that did not fail, and writes nothing', async (t) => {
  const { db, post } = await boot(t);
  const job = plainJob(db);
  const failed = ended(db, job, 1, { status: 'fail' });
  assert.equal((await post(dismissPath(failed.id), {})).status, 401);
  assert.equal((await post(dismissPath('-x'))).status, 400);
  assert.equal((await post(dismissPath('a'.repeat(129)))).status, 400);
  assert.equal((await post(dismissPath('no-such-run'))).status, 404);
  for (const status of ['ok', 'running', 'queued', 'killed', 'skipped']) {
    const run = insertRun(db, { jobId: job.id, status, trigger: 'manual' });
    assert.equal((await post(dismissPath(run.id))).status, 409, status);
  }
  assert.deepEqual(dismissedRows(db), []);
});

// --- the overview answer, pinned before the code moved -----------------------
test('GET /api/v2/overview: next24h is byte-equal to the answer before the move', async (t) => {
  const { db, pause, get } = await boot(t, { snap: usageAt(50) });
  const [soon, later, far] = [iso(Date.now() + 2 * H), iso(Date.now() + 5 * H), iso(Date.now() + 72 * H)];
  const once = (at) => ({ type: 'once', at });
  const jLater = plainJob(db, { name: 'later', enabled: true, schedule: once(later) });
  const jSoon = plainJob(db, { name: 'soon', enabled: true, schedule: once(soon), params: { command: 'true', budget: { minHeadroomPct: 60 } } });
  const jFar = plainJob(db, { name: 'far', enabled: true, schedule: once(far) });
  const jReset = plainJob(db, { name: 'reset', enabled: true, schedule: { type: 'afterReset', window: 'nope', offsetMin: 5 } });
  plainJob(db, { name: 'spent', enabled: true });
  plainJob(db, { name: 'broken', enabled: true, schedule: { type: 'nonsense' } });
  plainJob(db, { name: 'off' });

  const budgetReason = { code: 'job_min_headroom', minHeadroomPct: 60, leftPct: 50, message: 'job needs 60% headroom (50% left)' };
  const entry = (job, at, { mode = null, budget = null } = {}) => ({
    jobId: job.id, jobName: job.name, type: 'command', schedule: job.schedule, at, unknown: at === null,
    anchoredToReset: at === null, admitted: !mode && !budget,
    blockedBy: { pause: mode ? { mode } : null, budget },
  });
  const expected = (asOf, mode) => JSON.stringify({
    asOf, pauseMode: mode ?? 'off', suppressedByPause: !!mode,
    fires: [entry(jSoon, soon, { mode, budget: budgetReason }), entry(jLater, later, { mode }), entry(jReset, null, { mode })],
    beyond: [entry(jFar, far, { mode })],
    disabledNeverFireCount: 1,
  });
  for (const mode of [null, 'hold']) {
    if (mode) pause.set({ mode });
    const { body } = await get('/api/v2/overview');
    assert.equal(body.next24h.asOf, body.generatedAt);
    assert.equal(JSON.stringify(body.next24h), expected(body.generatedAt, mode));
  }
});
