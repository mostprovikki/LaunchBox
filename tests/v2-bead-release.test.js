// claude-scheduler-6ei.7: POST /api/v2/projects/:id/beads/:beadId/release {runId}.
// A run that died holding its claim leaves the bead in progress, where `bd ready`
// never offers it again. This route hands such a bead back, and only such a bead:
// never one a person holds, never one that may still be running.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { agents, tmpData, extensions, fakeBd, bdReadyRow } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb, createProject, createJob, insertRun, updateRun, acquireLease, releaseLease } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createProjects } from '../lib/projects.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

const CONFIG = { autoLabel: 'unattended', maxConcurrent: 1, defaults: { timeoutMin: 30, model: 'default', notify: 'failure' } };
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();

// A project whose bead sp-1 has one run, stranded, and is still claimed by LaunchBox.
// `bead` changes what bd shows (null: bd does not know it), `update` is bd's reply
// to the write, `onShow` runs while bd is being read.
async function boot(t, { bead = {}, update = null, show = null, onShow = null } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const state = { bead: bead && { id: 'sp-1', status: 'in_progress', assignee: 'launchbox', labels: ['unattended'], ...bead } };
  const hooks = { onShow };
  const bd = fakeBd({
    '--version': { stdout: 'bd version 1.1.0 (Homebrew)' },
    where: { stdout: JSON.stringify({ path: '/repo/.beads', database_path: '/repo/.beads/embeddeddolt' }) },
    ready: { stdout: '[]' },
    show: ({ args }) => {
      hooks.onShow?.();
      if (show) return show;
      return state.bead
        ? { stdout: JSON.stringify([bdReadyRow(state.bead)]) }
        : { code: 1, stderr: `Error fetching ${args[1]}: no issue found matching "${args[1]}"` };
    },
    update: () => {
      if (update) return update;
      state.bead = { ...state.bead, status: 'open', assignee: undefined };
      return { stdout: '' };
    },
  });
  const beads = createBeads({ db, execFileFn: bd });
  const runner = { events: new EventEmitter(), start: () => assert.fail('releasing a bead must start nothing'), getRunning: () => [], isRunning: () => false };
  const projects = createProjects({ agents, db, beads, runner });
  const token = ensureToken();
  const app = createApp({
    db, runner, scheduler: createScheduler({ db, runner }), extensions, awake: null, token,
    projects, beads, branches: { list: async () => [] }, uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { projects.stop(); server.close(); });
  const project = createProject(db, { name: 'repo', path: '/repo', state: 'active', config: CONFIG, beadsDir: '/repo/.beads' });
  const job = createJob(db, {
    name: 'repo: a bead', type: 'claude', cwd: '/wt', schedule: '@manual', enabled: false,
    params: { prompt: 'x', _beadId: 'sp-1', _projectId: project.id, _beadTitle: 'a bead' },
  });
  const addRun = (min, patch) => {
    const run = insertRun(db, { jobId: job.id, status: patch.status, trigger: 'beads' });
    db.prepare('UPDATE runs SET createdAt = ? WHERE id = ?').run(ago(min), run.id);
    updateRun(db, run.id, patch);
    return run.id;
  };
  const stranded = (min) => addRun(min, { status: 'killed', beadOutcome: 'stranded', finishedAt: ago(min) });
  const runId = stranded(60);

  const call = async (method, path, body, auth = `Bearer ${token}`) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: auth },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return {
    db, bd, project, projects, runId, state, hooks, addRun, stranded,
    writes: () => bd.calls.filter((c) => c.sub === 'update').map((c) => c.args),
    release: (body = { runId }, { id = 'sp-1', projectId = project.id, auth } = {}) => (
      call('POST', `projects/${projectId}/beads/${id}/release`, body, auth)),
    needs: async () => (await call('GET', 'today')).body.needs.items.map((i) => `${i.kind} ${i.beadId}`),
    inbox: async () => (await call('GET', 'inbox')).body.handedBack.map((i) => i.beadId),
  };
}

async function refused(ctx, status, code, what, body) {
  const r = await ctx.release(body);
  assert.equal(r.status, status, `${what}: ${JSON.stringify(r.body)}`);
  assert.equal(r.body.code, code, what);
  assert.ok(r.body.error, what);
  assert.deepEqual(ctx.writes(), [], `${what}: bd must not be asked to write`);
}

test('a bead that a person claimed is refused and bd writes nothing', async (t) => {
  for (const assignee of ['Vigneshwar', 'launchbox2', undefined]) {
    const ctx = await boot(t, { bead: { assignee } });
    await refused(ctx, 409, 'not-ours', `held by ${assignee}`);
  }
});

test('a stranded bead is made open and unassigned, and leaves the list at once', async (t) => {
  for (const assignee of ['launchbox', 'launchbox-run', 'claude-scheduler']) {
    const ctx = await boot(t, { bead: { assignee } });
    assert.deepEqual(await ctx.needs(), ['stuck sp-1']);
    const r = await ctx.release();
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ok: true, projectId: ctx.project.id, beadId: 'sp-1' });
    assert.deepEqual(ctx.writes(), [['update', 'sp-1', '--status', 'open', '--assignee', '']]);
    assert.deepEqual(await ctx.needs(), [], 'before any poll');
    assert.deepEqual(await ctx.inbox(), [], 'the Inbox agrees');
    await ctx.projects.pollProject(ctx.project.id);
    assert.deepEqual(await ctx.needs(), [], 'after a poll');
  }
});

test('a freed bead that a later run strands again is back on the list', async (t) => {
  const ctx = await boot(t);
  assert.equal((await ctx.release()).status, 200);
  const again = ctx.stranded(5);
  ctx.state.bead = { ...ctx.state.bead, status: 'in_progress', assignee: 'launchbox' };
  assert.deepEqual(await ctx.needs(), ['stuck sp-1']);
  assert.equal((await ctx.release({ runId: again })).status, 200);
  assert.deepEqual(await ctx.needs(), []);
});

test('a bead with a held lease is refused; a lease given back does not count', async (t) => {
  const ctx = await boot(t);
  acquireLease(ctx.db, { projectId: ctx.project.id, beadId: 'sp-1' });
  await refused(ctx, 409, 'running', 'held lease');
  assert.equal(ctx.bd.calls.length, 0, 'refused before bd is read');
  releaseLease(ctx.db, ctx.project.id, 'sp-1');
  assert.equal((await ctx.release()).status, 200);
});

test('a bead with a run that is still going is refused', async (t) => {
  for (const status of ['running', 'queued']) {
    const ctx = await boot(t);
    ctx.addRun(90, { status });
    await refused(ctx, 409, 'running', `an older run is ${status}`);
    assert.equal(ctx.bd.calls.length, 0, 'refused before bd is read');
  }
});

test('a lease taken while bd is being read is seen before the write', async (t) => {
  const ctx = await boot(t);
  ctx.hooks.onShow = () => acquireLease(ctx.db, { projectId: ctx.project.id, beadId: 'sp-1' });
  await refused(ctx, 409, 'running', 'lease taken meanwhile');
});

test('only the newest run counts, and only when it is stranded', async (t) => {
  const older = await boot(t);
  older.stranded(5);
  await refused(older, 409, 'changed', 'a newer run than the one seen');

  for (const beadOutcome of ['handed-back', 'closed', null]) {
    const ctx = await boot(t);
    const runId = ctx.addRun(5, { status: 'fail', beadOutcome, finishedAt: ago(5) });
    await refused(ctx, 409, 'not-stranded', `newest outcome ${beadOutcome}`, { runId });
    assert.equal(ctx.bd.calls.length, 0, 'refused before bd is read');
  }
});

// The assignee stays on a closed bead: writing `--status open` would reopen it.
test('a bead that was closed or deferred meanwhile is not reopened', async (t) => {
  for (const status of ['closed', 'deferred', 'blocked']) {
    const ctx = await boot(t, { bead: { status } });
    await refused(ctx, 409, 'not-claimed', status);
  }
});

test('a bad request is 400, an unknown bead or project 404, no token 401', async (t) => {
  const ctx = await boot(t);
  assert.equal((await ctx.release({ runId: ctx.runId }, { id: '-rf' })).status, 400);
  for (const runId of [undefined, null, '', 1, 'x'.repeat(129)]) assert.equal((await ctx.release({ runId })).status, 400, String(runId));
  assert.equal((await ctx.release(undefined, { id: 'sp-404' })).status, 404);
  assert.equal((await ctx.release(undefined, { projectId: 'nope' })).status, 404);
  assert.equal((await ctx.release(undefined, { auth: '' })).status, 401);
  assert.equal(ctx.bd.calls.length, 0);
  await refused(await boot(t, { bead: null }), 404, 'not-found', 'gone from bd');
});

test('a busy bd is 503 and a failing one 502, and the bead stays on the list', async (t) => {
  for (const [reply, status] of [[{ timeout: true }, 503], [{ code: 1, stderr: 'disk full' }, 502]]) {
    for (const opts of [{ update: reply }, { show: reply }]) {
      const ctx = await boot(t, opts);
      const r = await ctx.release();
      assert.equal(r.status, status, JSON.stringify(r.body));
      assert.equal(r.body.busy, status === 503);
      assert.deepEqual(await ctx.needs(), ['stuck sp-1']);
    }
  }
});
