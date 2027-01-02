// claude-scheduler-6ei.6: GET /api/v2/projects/:id/ready-all and
// PUT /api/v2/projects/:id/beads/:beadId/given {on}.
// Giving adds the repo's own auto label, taking back removes it. Neither
// activates anything: only an active project's poll starts a bead.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { agents, tmpData, tmpDir, extensions, fakeBd, bdReadyRow } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { installRunHooks } from '../lib/run-profile.js';
import { openDb, createProject, getProject, insertRun } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createProjects } from '../lib/projects.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

const LABEL = 'night-shift';
const CONFIG = { autoLabel: LABEL, maxConcurrent: 1, defaults: { timeoutMin: 30, model: 'default', notify: 'failure' } };

// The `blocked` ones exist but are not in `bd ready`.
const graph = () => new Map([
  { id: 'sp-1', title: 'plain', priority: 1 },
  { id: 'sp-given', title: 'given', labels: ['x', LABEL], design: 'unattended: yes' },
  { id: 'sp-epic', title: 'an epic', issue_type: 'epic' },
  { id: 'sp-blocked', title: 'blocked', blocked: true },
  { id: 'sp-held', title: 'held', status: 'in_progress', assignee: 'claude:Editor@wG:p8', started_at: '2027-01-02T10:00:00Z', blocked: true },
  { id: 'sp-own', title: 'runs here', status: 'in_progress', assignee: 'launchbox', blocked: true },
  { id: 'sp-blocked-given', title: 'blocked', labels: [LABEL], blocked: true },
].map((b) => [b.id, b]));
const row = ({ blocked, ...b }) => bdReadyRow(b);
const valueOf = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);

async function boot(t, { state = 'active', file = CONFIG, stored = CONFIG, update = null, ready = null, refuse = false } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const repo = tmpDir('lb-give-');
  if (file !== null) writeFileSync(join(repo, '.scheduler.json'), typeof file === 'string' ? file : JSON.stringify(file));
  const beadsById = graph();
  const bd = fakeBd({
    '--version': { stdout: 'bd version 1.1.0 (Homebrew)' },
    where: { stdout: JSON.stringify({ path: `${repo}/.beads`, database_path: `${repo}/.beads/embeddeddolt` }) },
    ready: ({ args }) => {
      if (ready) return ready;
      const label = valueOf(args, '--label');
      const rows = [...beadsById.values()].filter((b) => !b.blocked && (!label || b.labels?.includes(label)));
      return { stdout: JSON.stringify(rows.map(row)) };
    },
    list: ({ args }) => ({ stdout: JSON.stringify([...beadsById.values()].filter((b) => b.status === args.find((a) => a.startsWith('--status='))?.slice(9)).map(row)) }),
    show: ({ args }) => {
      const b = beadsById.get(args[1]);
      return b
        ? { stdout: JSON.stringify([row(b)]) }
        : { code: 1, stderr: `Error fetching ${args[1]}: no issue found matching "${args[1]}"` };
    },
    update: ({ args }) => {
      if (update) return update;
      const b = beadsById.get(args[1]);
      const add = valueOf(args, '--add-label');
      const del = valueOf(args, '--remove-label');
      if (add) b.labels = [...(b.labels ?? []), add];
      if (del) b.labels = b.labels.filter((l) => l !== del);
      return { stdout: JSON.stringify([row(b)]) };
    },
  });
  const beads = createBeads({ db, execFileFn: bd });
  const starts = [];
  const runner = {
    events: new EventEmitter(),
    start(job, trigger) {
      const run = insertRun(db, { jobId: job.id, status: 'running', trigger });
      starts.push(job.params._beadId);
      return run;
    },
    getRunning: () => [], isRunning: () => false,
  };
  const projects = createProjects({ agents, db, beads, runner });
  const asked = [];
  const writes = () => bd.calls.filter((c) => c.sub === 'update').map((c) => c.args);
  const approval = {
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => {
      asked.push({ ...spec, writesBefore: writes().length });
      return refuse ? { ok: false, code: 'approval_denied' } : { ok: true };
    },
    events: new EventEmitter(),
  };
  const token = ensureToken();
  const app = createApp({
    db, runner, scheduler: createScheduler({ db, runner }), extensions, awake: null, approval, token,
    projects, beads, branches: { list: async () => [] }, uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { projects.stop(); server.close(); });
  const project = createProject(db, { name: 'repo', path: repo, state, config: stored, beadsDir: `${repo}/.beads` });
  installRunHooks(project);

  const call = async (method, path, body, auth = `Bearer ${token}`) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/projects/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    db, project, projects, starts, asked, beadsById, call, writes,
    readyAll: () => call('GET', `${project.id}/ready-all`),
    give: (bead, body) => call('PUT', `${project.id}/beads/${bead}/given`, body),
  };
}

function assertUntouched(ctx, what) {
  assert.deepEqual(ctx.writes(), [], `${what}: nothing may be written`);
  assert.equal(ctx.asked.length, 0, `${what}: no Touch ID may be asked`);
}

test('a bead given in a project that is not active does not start', async (t) => {
  for (const state of ['pending', 'paused']) {
    const ctx = await boot(t, { state });
    const r = await ctx.give('sp-1', { on: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.ok(ctx.beadsById.get('sp-1').labels.includes(LABEL));
    await ctx.projects.pollAll();
    await ctx.projects.pollProject(ctx.project.id);
    assert.deepEqual(ctx.starts, [], state);
    assert.equal(getProject(ctx.db, ctx.project.id).state, state, 'giving a bead must not activate the project');
  }
  // The same steps in an active project do start it, so the checks above can fail.
  const active = await boot(t);
  active.beadsById.delete('sp-given');
  await active.give('sp-1', { on: true });
  assert.deepEqual(active.starts, [], 'the route itself starts nothing');
  await active.projects.pollProject(active.project.id);
  assert.deepEqual(active.starts, ['sp-1']);
});

test('ready-all lists every ready bead but epics, given or not', async (t) => {
  const ctx = await boot(t, { state: 'pending' });
  const r = await ctx.readyAll();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.beads, [
    { id: 'sp-1', title: 'plain', priority: 1, given: false, fit: 'unjudged', why: null },
    { id: 'sp-given', title: 'given', priority: 2, given: true, fit: 'good', why: null },
  ]);
  assert.deepEqual(r.body.taken, [{ id: 'sp-held', title: 'held', holder: 'claude:Editor@wG:p8', since: '2027-01-02T10:00:00Z' }], 'not what LaunchBox runs itself');
  assertUntouched(ctx, 'reading');
});

test('giving asks for Touch ID with a grace period, then adds exactly the auto label', async (t) => {
  const ctx = await boot(t);
  const r = await ctx.give('sp-1', { on: true, label: 'evil', autoLabel: 'evil' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true, projectId: ctx.project.id, beadId: 'sp-1', given: true });
  assert.deepEqual(ctx.writes(), [['update', 'sp-1', '--add-label', LABEL]]);
  assert.equal(ctx.asked.length, 1);
  assert.equal(ctx.asked[0].action, 'bead.give');
  assert.equal(ctx.asked[0].grace, true);
  assert.equal(ctx.asked[0].writesBefore, 0, 'authorize, then write');
  assert.match(ctx.asked[0].detail, /sp-1.*plain.*repo/);
});

test('a refused Touch ID writes nothing', async (t) => {
  const ctx = await boot(t, { refuse: true });
  const r = await ctx.give('sp-1', { on: true });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'approval_denied');
  assert.deepEqual(ctx.writes(), []);
});

test('taking back removes exactly the auto label without Touch ID, ready or not', async (t) => {
  const ctx = await boot(t, { refuse: true });
  for (const id of ['sp-given', 'sp-blocked-given']) {
    const r = await ctx.give(id, { on: false });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.given, false);
  }
  assert.deepEqual(ctx.writes(), [
    ['update', 'sp-given', '--remove-label', LABEL],
    ['update', 'sp-blocked-given', '--remove-label', LABEL],
  ]);
  assert.deepEqual(ctx.beadsById.get('sp-given').labels, ['x']);
  assert.equal(ctx.asked.length, 0);
});

test('a bead that already is what was asked for is a 200 with no write and no Touch ID', async (t) => {
  const ctx = await boot(t);
  assert.equal((await ctx.give('sp-given', { on: true })).status, 200);
  assert.equal((await ctx.give('sp-1', { on: false })).status, 200);
  assertUntouched(ctx, 'no change');
});

test('giving a bead that is not ready, or an epic, is 409', async (t) => {
  const ctx = await boot(t);
  for (const [id, code] of [['sp-blocked', 'not-ready'], ['sp-blocked-given', 'not-ready'], ['sp-epic', 'epic']]) {
    const r = await ctx.give(id, { on: true });
    assert.equal(r.status, 409, id);
    assert.equal(r.body.code, code);
    assert.ok(r.body.error);
  }
  assertUntouched(ctx, 'not ready');
});

test('a bad id or body is 400, an unknown bead or project 404, no token 401', async (t) => {
  const ctx = await boot(t);
  assert.equal((await ctx.give('-rf', { on: true })).status, 400);
  for (const on of [undefined, null, 'true', 1]) assert.equal((await ctx.give('sp-1', { on })).status, 400, String(on));
  for (const on of [true, false]) assert.equal((await ctx.give('sp-404', { on })).status, 404);
  assert.equal((await ctx.call('PUT', 'nope/beads/sp-1/given', { on: true })).status, 404);
  assert.equal((await ctx.call('GET', 'nope/ready-all')).status, 404);
  assert.equal((await ctx.call('GET', `${ctx.project.id}/ready-all`, undefined, '')).status, 401);
  assert.equal((await ctx.call('PUT', `${ctx.project.id}/beads/sp-1/given`, { on: true }, '')).status, 401);
  assertUntouched(ctx, 'bad requests');
});

test('a project without a valid config is 409 on both routes', async (t) => {
  const cases = [
    { file: {} },
    { file: '{ nope' },
    { file: null, stored: {} },
    // bd would read this label as two.
    { file: { autoLabel: 'a,b' }, state: 'pending' },
  ];
  for (const opts of cases) {
    const ctx = await boot(t, opts);
    const answers = [await ctx.readyAll(), await ctx.give('sp-1', { on: true }), await ctx.give('sp-given', { on: false })];
    for (const r of answers) {
      assert.equal(r.status, 409, JSON.stringify(opts));
      assert.equal(r.body.code, 'no-config');
      assert.ok(r.body.error);
    }
    assertUntouched(ctx, JSON.stringify(opts));
  }
});

// The poller's own rule: an active project keeps the label the owner approved,
// any other project follows the file.
test('the label is the one the poller will look for', async (t) => {
  const file = { ...CONFIG, autoLabel: 'edited' };
  for (const [opts, label] of [[{ file }, LABEL], [{ file, state: 'pending' }, 'edited'], [{ file: null }, LABEL]]) {
    const ctx = await boot(t, opts);
    await ctx.give('sp-1', { on: true });
    assert.deepEqual(ctx.writes(), [['update', 'sp-1', '--add-label', label]], JSON.stringify(opts));
  }
});

test('a busy bd is 503 and a failing one 502, never a success', async (t) => {
  for (const [reply, status] of [[{ timeout: true }, 503], [{ code: 1, stderr: 'disk full' }, 502]]) {
    const w = await boot(t, { update: reply });
    const rd = await boot(t, { ready: reply });
    const answers = [
      await w.give('sp-1', { on: true }), await w.give('sp-given', { on: false }),
      await rd.readyAll(), await rd.give('sp-1', { on: true }),
    ];
    for (const r of answers) {
      assert.equal(r.status, status, JSON.stringify(r.body));
      assert.equal(r.body.busy, status === 503);
    }
    assertUntouched(rd, 'ready failed');
  }
});
