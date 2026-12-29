// Task 8 (frontdesk changes): POST /api/v2/projects/:id/beads/:beadId/retry.
// Token only, never Touch ID. Everything the server can decide itself is refused
// before bd runs; a refusal leaves the bead where it was.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { agents, tmpData, extensions, fakeBd, bdReadyRow } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { installRunHooks } from '../lib/run-profile.js';
import { openDb, createProject, setProjectHold, updateProject, updateRun, insertRun, findJobByBead, getRun } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createProjects, RETRY_CAP, RETRY_REFUSALS } from '../lib/projects.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

let currentToken = null;
const CONFIG = { autoLabel: 'unattended', maxConcurrent: 1, defaults: { timeoutMin: 30, model: 'default', notify: 'failure' } };
const readyRows = (...ids) => JSON.stringify(ids.map((id) => bdReadyRow({ id, labels: ['unattended'] })));

function fakeApprover() {
  const asked = [];
  return {
    asked,
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return { ok: true }; },
    events: new EventEmitter(),
  };
}

// Same stand-in as tests/projects.test.js, plus `admit`: a refusal is a skipped
// run, as the real runner records one.
function fakeRunner({ db, admit = null }) {
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const starts = [];
  let n = 0;
  return {
    events, starts,
    start(job, trigger) {
      const id = `run-${++n}`;
      const why = admit?.(job, trigger) ?? null;
      const status = why ? 'skipped' : 'running';
      const meta = why ? JSON.stringify({ skipReason: why }) : null;
      db.prepare('INSERT INTO runs (id, jobId, status, trigger, createdAt, meta) VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, job.id, status, trigger, new Date().toISOString(), meta);
      const run = { id, jobId: job.id, status, trigger, meta: why ? { skipReason: why } : undefined };
      starts.push({ job, trigger, run });
      return run;
    },
    finish(runId, status) { events.emit(`done:${runId}`, status); },
    // Not used by these routes; here so createApp can wire the rest.
    getRunning: () => [], isRunning: () => false,
  };
}

async function boot({ admit = null, pause = null } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const approval = fakeApprover();
  const bd = fakeBd({
    '--version': { stdout: 'bd version 1.1.0 (Homebrew)' },
    where: { stdout: JSON.stringify({ path: '/repo/.beads', database_path: '/repo/.beads/embeddeddolt' }) },
    ready: { stdout: readyRows('sp-1') },
    show: ({ args }) => ({ stdout: readyRows(args[1]) }),
    update: ({ args }) => ({ stdout: readyRows(args[1]) }),
  });
  const beads = createBeads({ db, execFileFn: bd });
  const runner = fakeRunner({ db, admit });
  const scheduler = createScheduler({ db, runner });
  const projects = createProjects({ agents, db, beads, runner, ...(pause ? { pause } : {}) });
  currentToken = ensureToken();
  const app = createApp({
    db, runner, scheduler, extensions, awake: null, approval, token: currentToken,
    projects, beads, pause, branches: { list: async () => [] }, uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const project = createProject(db, { name: 'repo', path: '/repo', state: 'active', config: CONFIG, beadsDir: '/repo/.beads' });
  installRunHooks(project);
  return {
    db, bd, beads, runner, projects, approval, project, server,
    base: () => `http://127.0.0.1:${server.address().port}`,
    close() { projects.stop(); server.close(); },
  };
}

async function call(base, method, path, body = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${currentToken}` },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const retryP = (id, bead = 'sp-1') => `/api/v2/projects/${id}/beads/${bead}/retry`;

// Starts sp-1 through the poller, then hands it back as the runner would: the
// bead's job row exists and its newest run is a handed-back one. Returns the runId.
async function handedBack(ctx, { outcome = 'handed-back' } = {}) {
  const first = await ctx.projects.pollProject(ctx.project.id, { only: 'sp-1' });
  const runId = first.started[0].runId;
  const finished = new Promise((resolve) => ctx.projects.events.once('finished', resolve));
  ctx.runner.finish(runId, 'fail');
  await finished;
  updateRun(ctx.db, runId, { status: 'fail', beadOutcome: outcome, finishedAt: new Date().toISOString() });
  ctx.bd.calls.length = 0;
  return runId;
}

// RETRY_CAP hand-backs, the newest being `runId`'s.
function capIt(ctx, runId) {
  const job = findJobByBead(ctx.db, ctx.project.id, 'sp-1');
  const now = Date.now();
  for (let i = 0; i < RETRY_CAP - 1; i++) {
    const r = insertRun(ctx.db, { jobId: job.id, status: 'fail', trigger: 'beads' });
    ctx.db.prepare('UPDATE runs SET createdAt = ? WHERE id = ?').run(new Date(now - (RETRY_CAP + i) * 3600e3).toISOString(), r.id);
    updateRun(ctx.db, r.id, { status: 'fail', beadOutcome: 'handed-back', finishedAt: new Date(now - 3600e3).toISOString() });
  }
  ctx.db.prepare('UPDATE runs SET createdAt = ? WHERE id = ?').run(new Date(now - 1000).toISOString(), runId);
}

test('refused before bd runs: bad bead id, missing runId, unknown project, unknown bead', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  const base = ctx.base();
  const bad = await call(base, 'POST', retryP(ctx.project.id, '-rf'), { runId });
  assert.equal(bad.status, 400);
  assert.ok(bad.body.code && bad.body.error);
  for (const body of [{}, { runId: '' }, { runId: 7 }, { runId: 'x'.repeat(129) }]) {
    const r = await call(base, 'POST', retryP(ctx.project.id), body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.ok(r.body.code && r.body.error);
  }
  const noProject = await call(base, 'POST', retryP('nope'), { runId });
  assert.equal(noProject.status, 404);
  assert.ok(noProject.body.code);
  const noBead = await call(base, 'POST', retryP(ctx.project.id, 'sp-404'), { runId });
  assert.equal(noBead.status, 404);
  // A 404 means the card's project or bead is gone: frontdesk may drop the card.
  assert.ok(RETRY_REFUSALS.stale.includes(noBead.body.code), noBead.body.code);
  assert.ok(RETRY_REFUSALS.stale.includes(noProject.body.code), noProject.body.code);
  assert.equal(ctx.bd.calls.length, 0, 'bd must not have run');
  assert.equal(ctx.runner.starts.length, 1, 'only the seeding start');
});

test('a pending or paused project is refused project-not-active before bd runs', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  for (const state of ['pending', 'paused']) {
    updateProject(ctx.db, ctx.project.id, { state });
    const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
    assert.equal(r.status, 409, state);
    assert.equal(r.body.code, 'project-not-active');
    assert.ok(r.body.error);
  }
  assert.equal(ctx.bd.calls.length, 0, 'bd must not have run');
  assert.equal(ctx.runner.starts.length, 1);
});

test('a held project is refused project-held before bd runs', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  setProjectHold(ctx.db, ctx.project.id, '2026-12-18T10:00:00.000Z');
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'project-held');
  assert.equal(ctx.bd.calls.length, 0, 'bd must not have run');
  assert.equal(ctx.runner.starts.length, 1);
});

test('a global pause is refused paused before bd runs', async (t) => {
  let mode = 'off';
  const pause = { mode: () => mode, blocksSchedule: () => mode !== 'off', status: () => ({ mode }), gate: () => null, stop() {}, refresh() {} };
  const ctx = await boot({ pause });
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  mode = 'hold';
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'paused');
  assert.equal(ctx.bd.calls.length, 0, 'bd must not have run');
  assert.equal(ctx.runner.starts.length, 1);
});

test('a stale runId is refused changed before bd runs', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  await handedBack(ctx);
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId: 'an-older-run' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'changed');
  assert.equal(ctx.bd.calls.length, 0, 'bd must not have run');
  assert.equal(ctx.runner.starts.length, 1);
});

test('a stranded bead is refused stranded', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx, { outcome: 'stranded' });
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'stranded');
  assert.equal(ctx.bd.calls.length, 0);
  assert.equal(ctx.runner.starts.length, 1);
});

test('a capped handed-back bead starts once, with capOverridden true', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  capIt(ctx, runId);
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.capOverridden, true);
  assert.equal(r.body.projectId, ctx.project.id);
  assert.equal(r.body.beadId, 'sp-1');
  assert.ok(r.body.runId && r.body.runId !== runId);
  assert.ok(r.body.jobId);
  assert.equal(ctx.runner.starts.length, 2);
  assert.equal(ctx.runner.starts[1].trigger, 'beads');
  assert.equal(getRun(ctx.db, r.body.runId).status, 'running');
});

test('a second retry with the same runId starts nothing', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  const a = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(a.status, 200, JSON.stringify(a.body));
  // Tapped again at once: the newest run is the running one, not a hand-back.
  const quick = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(quick.status, 409);
  assert.equal(quick.body.code, 'not-handed-back');
  // Replayed late, after the retry itself handed back: a hand-back again, but
  // not the one the owner saw, so the old runId is refused.
  const finished = new Promise((resolve) => ctx.projects.events.once('finished', resolve));
  ctx.runner.finish(a.body.runId, 'fail');
  await finished;
  updateRun(ctx.db, a.body.runId, { status: 'fail', beadOutcome: 'handed-back', finishedAt: new Date().toISOString() });
  const late = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(late.status, 409);
  assert.equal(late.body.code, 'changed');
  assert.equal(ctx.runner.starts.length, 2, 'one seeding start and one retry, no more');
});

test('a budget-refused retry leaves the bead in the inbox', async (t) => {
  let refuse = false;
  const ctx = await boot({ admit: () => (refuse ? 'weekly budget spent' : null) });
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  refuse = true;
  const r = await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'guard');
  assert.match(r.body.error, /weekly budget spent/);
  const inbox = await call(ctx.base(), 'GET', '/api/v2/inbox', undefined);
  assert.equal(inbox.status, 200);
  assert.ok(inbox.body.handedBack.some((h) => h.beadId === 'sp-1'), JSON.stringify(inbox.body));
});

test('the retry route never asks Touch ID', async (t) => {
  const ctx = await boot();
  t.after(() => ctx.close());
  const runId = await handedBack(ctx);
  await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId: 'stale' });
  await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  await call(ctx.base(), 'POST', retryP(ctx.project.id), { runId });
  assert.equal(ctx.approval.asked.length, 0);
});
