// claude-scheduler-6ei.5: POST /api/v2/projects/:id/beads/:beadId/answer.
// The owner's answer is noted on the bead, then the bead is retried. In that
// order: no retry without the note, and no note for a run the owner did not see.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { agents, tmpData, extensions, fakeBd, bdReadyRow } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { installRunHooks } from '../lib/run-profile.js';
import { openDb, createProject, setProjectHold, updateRun, insertRun, findJobByBead } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createProjects } from '../lib/projects.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

const CONFIG = { autoLabel: 'unattended', maxConcurrent: 1, defaults: { timeoutMin: 30, model: 'default', notify: 'failure' } };
const readyRows = (...ids) => JSON.stringify(ids.map((id) => bdReadyRow({ id, labels: ['unattended'] })));
const PREFIX = /^Answer from the owner, \d{4}-\d\d-\d\d \d\d:\d\d: /;
const PREFIX_CHARS = 'Answer from the owner, 2026-12-29 14:05: '.length;

function fakeRunner(db) {
  const events = new EventEmitter();
  const starts = [];
  return {
    events, starts,
    start(job, trigger) {
      const run = insertRun(db, { jobId: job.id, status: 'running', trigger });
      starts.push(run);
      return run;
    },
    getRunning: () => [], isRunning: () => false,
  };
}

// A project whose bead sp-1 has one run, handed back. `note` is bd's reply to `bd note`.
async function boot(t, { note = { stdout: '' } } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const bd = fakeBd({
    '--version': { stdout: 'bd version 1.1.0 (Homebrew)' },
    where: { stdout: JSON.stringify({ path: '/repo/.beads', database_path: '/repo/.beads/embeddeddolt' }) },
    ready: { stdout: readyRows('sp-1') },
    show: ({ args }) => ({ stdout: readyRows(args[1]) }),
    update: ({ args }) => ({ stdout: readyRows(args[1]) }),
    note,
  });
  const beads = createBeads({ db, execFileFn: bd });
  const runner = fakeRunner(db);
  const projects = createProjects({ agents, db, beads, runner });
  const asked = [];
  const approval = {
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return { ok: true }; },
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
  const project = createProject(db, { name: 'repo', path: '/repo', state: 'active', config: CONFIG, beadsDir: '/repo/.beads' });
  installRunHooks(project);

  const first = await projects.pollProject(project.id, { only: 'sp-1' });
  const runId = first.started[0].runId;
  const finished = new Promise((resolve) => projects.events.once('finished', resolve));
  runner.events.emit(`done:${runId}`, 'fail');
  await finished;
  updateRun(db, runId, { status: 'fail', beadOutcome: 'handed-back', finishedAt: new Date().toISOString() });
  bd.calls.length = 0;
  runner.starts.length = 0;

  return {
    db, bd, runner, project, runId, asked,
    notes: () => bd.calls.filter((c) => c.sub === 'note').map((c) => c.args),
    async answer(body, { bead = 'sp-1', projectId = project.id } = {}) {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/v2/projects/${projectId}/beads/${bead}/answer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
  };
}

function assertUntouched(ctx, what) {
  assert.equal(ctx.bd.calls.length, 0, `${what}: bd must not have run`);
  assert.equal(ctx.runner.starts.length, 0, `${what}: nothing may start`);
}

test('an answer to an older run writes no note', async (t) => {
  const ctx = await boot(t);
  const job = findJobByBead(ctx.db, ctx.project.id, 'sp-1');
  const newer = insertRun(ctx.db, { jobId: job.id, status: 'fail', trigger: 'beads' });
  updateRun(ctx.db, newer.id, { status: 'fail', beadOutcome: 'handed-back', finishedAt: new Date().toISOString() });
  const r = await ctx.answer({ runId: ctx.runId, text: 'Use the second option.' });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'changed');
  assert.ok(r.body.error);
  assertUntouched(ctx, 'older run');
});

test('the answer is noted as given, in one argument, and then the bead is retried', async (t) => {
  const ctx = await boot(t);
  const text = '  Use $(whoami) & "B";\n--force `x`\nthen stop.  ';
  const before = Math.floor(Date.now() / 60_000) * 60_000;
  const r = await ctx.answer({ runId: ctx.runId, text });
  const after = Date.now();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  assert.equal(r.body.noted, true);
  assert.equal(r.body.beadId, 'sp-1');
  assert.equal(r.body.runId, ctx.runner.starts[0].id);
  assert.equal(ctx.runner.starts.length, 1);

  assert.equal(ctx.notes().length, 1);
  const args = ctx.notes()[0];
  assert.equal(args.length, 3);
  assert.deepEqual(args.slice(0, 2), ['note', 'sp-1']);
  assert.match(args[2], PREFIX);
  assert.equal(args[2].replace(PREFIX, ''), text, 'the text must not be changed');
  // A date-time without an offset is read as local time.
  const [, day, time] = /, (\S+) (\S+): /.exec(args[2]);
  const at = new Date(`${day}T${time}`).getTime();
  assert.ok(at >= before && at <= after, `${day} ${time} is not the local time`);

  assert.equal(ctx.bd.calls[0].sub, 'note', 'the note comes before the retry');
  assert.equal(ctx.asked.length, 0, 'token only, like the retry route');
});

test('empty, missing and too long texts are 400 and nothing is written', async (t) => {
  const ctx = await boot(t);
  for (const text of [undefined, null, 7, '', ' \n\t ', 'x'.repeat(4001)]) {
    const r = await ctx.answer({ runId: ctx.runId, text });
    assert.equal(r.status, 400, `${typeof text} of ${text?.length}`);
    assert.equal(r.body.code, 'invalid');
    assert.ok(r.body.error);
  }
  assertUntouched(ctx, 'bad text');
});

// beads.note() cuts a note at 4000 characters without a word. The agent must
// never get half an answer, so what does not fit whole is refused.
test('a text is noted whole or refused, never cut', async (t) => {
  const ctx = await boot(t);
  const fits = 4000 - PREFIX_CHARS;
  const long = await ctx.answer({ runId: ctx.runId, text: `${'x'.repeat(fits)}!` });
  assert.equal(long.status, 400, JSON.stringify(long.body));
  assert.match(long.body.error, new RegExp(String(fits)));
  assertUntouched(ctx, 'one character too many');
  const text = `${'x'.repeat(fits - 1)}!`;
  const r = await ctx.answer({ runId: ctx.runId, text });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(ctx.notes()[0][2].replace(PREFIX, ''), text);
});

test('a bad bead id or runId is 400, an unknown bead or project is 404', async (t) => {
  const ctx = await boot(t);
  const text = 'yes';
  assert.equal((await ctx.answer({ runId: ctx.runId, text }, { bead: '-rf' })).status, 400);
  for (const runId of [undefined, '', 7, 'x'.repeat(129)]) {
    assert.equal((await ctx.answer({ runId, text })).status, 400, String(runId));
  }
  for (const where of [{ bead: 'sp-404' }, { projectId: 'nope' }]) {
    const r = await ctx.answer({ runId: ctx.runId, text }, where);
    assert.equal(r.status, 404, JSON.stringify(where));
    assert.equal(r.body.code, 'not-found');
  }
  assertUntouched(ctx, 'bad or unknown ids');
});

test('when the note fails nothing is retried and the answer is 502', async (t) => {
  for (const [note, busy] of [[{ code: 1, stderr: 'disk full' }, false], [{ timeout: true }, true]]) {
    const ctx = await boot(t, { note });
    const r = await ctx.answer({ runId: ctx.runId, text: 'yes' });
    assert.equal(r.status, 502, JSON.stringify(r.body));
    assert.equal(r.body.noted, false);
    assert.equal(r.body.busy, busy);
    assert.ok(r.body.error);
    assert.deepEqual(ctx.bd.calls.map((c) => c.sub), ['note'], 'only the note was tried');
    assert.equal(ctx.runner.starts.length, 0);
  }
});

test('when the retry is refused the answer says the note landed, and why', async (t) => {
  const ctx = await boot(t);
  setProjectHold(ctx.db, ctx.project.id, '2026-12-18T10:00:00.000Z');
  const r = await ctx.answer({ runId: ctx.runId, text: 'yes' });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.noted, true);
  assert.equal(r.body.code, 'project-held');
  assert.match(r.body.error, /on hold/);
  assert.equal(ctx.notes().length, 1);
  assert.equal(ctx.runner.starts.length, 0);
});
