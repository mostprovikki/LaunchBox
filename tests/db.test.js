import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openSqlite } from '../lib/sqlite.js';
import { tmpData, validJob } from './helpers.js';
import {
  openDb, createJob, listJobs, getJob, updateJob, deleteJob,
  insertRun, updateRun, getRun, listRuns, lastRun, pruneRuns, failOrphanRuns,
  getSetting, setSetting, cleanupAll,
  insertUsageSnapshot, listUsageSnapshots, latestUsageSnapshot, pruneUsageSnapshots,
  recordRunUsage, getRunUsage, avgDeltaForJob,
  BEAD_OUTCOMES,
  createProject, listProjects, getProject, getProjectByPath, updateProject, deleteProject,
  acquireLease, getLease, listLeases, releaseLease, completeLease, attachLeaseRun,
  releaseOrphanLeases, setProjectHold, setPhoneMayUnhold,
  getTriageSettings, setTriageMode, setTriageSettings,
  claimTriage, updateTriage, getTriage, latestTriage, listTriage,
  shadowResults, triageMerges, findTriageJob,
} from '../lib/db.js';

function freshDb() {
  const dir = tmpData();
  return openDb(join(dir, 'test.db'));
}

test('job CRUD round-trip: schedule + params parsed, defaults applied', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  assert.ok(job.id);
  assert.equal(job.name, 'test job');
  assert.deepEqual(job.schedule, { type: 'cron', expr: '0 9 * * *' });
  assert.equal(job.params.prompt, 'do the thing');
  assert.equal(job.enabled, true);
  assert.equal(job.timeoutMin, 60);
  assert.equal(job.notify, 'failure');

  assert.equal(listJobs(db).length, 1);
  const upd = updateJob(db, job.id, {
    name: 'renamed', enabled: false,
    schedule: { type: 'once', at: '2030-01-01T00:00:00.000Z' },
    params: { ...job.params, model: 'opus' },
  });
  assert.equal(upd.name, 'renamed');
  assert.equal(upd.enabled, false);
  assert.equal(upd.schedule.type, 'once');
  assert.equal(upd.params.model, 'opus');

  deleteJob(db, job.id);
  assert.equal(getJob(db, job.id), null);
});

test('runs lifecycle: meta + progress round-trip, listing, lastRun, delete cascade', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  const r1 = insertRun(db, { jobId: job.id, status: 'running', trigger: 'schedule' });
  insertRun(db, { jobId: job.id, status: 'queued', trigger: 'manual' });

  updateRun(db, r1.id, {
    status: 'ok', exitCode: 0, durationMs: 12, logPath: '/tmp/x.log',
    meta: JSON.stringify({ sessionId: 'sess-1' }),
    progress: JSON.stringify({ activity: 'done', toolCalls: 2 }),
  });
  const got = getRun(db, r1.id);
  assert.equal(got.status, 'ok');
  assert.deepEqual(got.meta, { sessionId: 'sess-1' });
  assert.deepEqual(got.progress, { activity: 'done', toolCalls: 2 });

  assert.equal(listRuns(db, { jobId: job.id }).length, 2);
  assert.equal(listRuns(db, { status: 'queued' }).length, 1);
  assert.equal(lastRun(db, job.id).trigger, 'manual');

  const paths = deleteJob(db, job.id);
  assert.deepEqual(paths, ['/tmp/x.log']);
  assert.equal(listRuns(db).length, 0);
});

test('pruneRuns keeps newest N, never active runs', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  for (let i = 0; i < 5; i++) {
    const r = insertRun(db, { jobId: job.id, status: 'ok', trigger: 'schedule' });
    updateRun(db, r.id, { logPath: `/tmp/${i}.log` });
  }
  const active = insertRun(db, { jobId: job.id, status: 'running', trigger: 'schedule' });
  const pruned = pruneRuns(db, job.id, 3);
  assert.equal(pruned.length, 3); // 6 total, keep 3 newest, active among kept
  assert.ok(getRun(db, active.id));
});

test('failOrphanRuns marks running/queued as fail', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  insertRun(db, { jobId: job.id, status: 'running', trigger: 'schedule' });
  insertRun(db, { jobId: job.id, status: 'queued', trigger: 'schedule' });
  const r = insertRun(db, { jobId: job.id, status: 'running', trigger: 'schedule' });
  updateRun(db, r.id, { status: 'ok' });
  assert.equal(failOrphanRuns(db), 2);
  assert.equal(listRuns(db, { status: 'fail' }).length, 2);
});

test('settings + cleanupAll', () => {
  const db = freshDb();
  assert.equal(getSetting(db, 'maxConcurrent', '2'), '2');
  setSetting(db, 'maxConcurrent', 3);
  assert.equal(getSetting(db, 'maxConcurrent'), '3');

  const job = createJob(db, validJob());
  const r = insertRun(db, { jobId: job.id, status: 'running', trigger: 'manual' });
  updateRun(db, r.id, { logPath: '/tmp/a.log' });
  insertUsageSnapshot(db, { ok: true, available: true, windows: { five_hour: { percent: 1 } } });
  recordRunUsage(db, { runId: r.id, jobId: job.id, beforePct: { five_hour: 1 }, afterPct: { five_hour: 2 } });

  const paths = cleanupAll(db);
  assert.deepEqual(paths, ['/tmp/a.log']);
  assert.equal(listJobs(db).length, 0);
  assert.equal(listRuns(db).length, 0);
  assert.equal(listUsageSnapshots(db).length, 0);
  assert.equal(getRunUsage(db, r.id), null);
  assert.equal(getSetting(db, 'maxConcurrent'), '3'); // settings survive
});

test('usage snapshots: round-trip, okOnly filter, prune keeps newest N', () => {
  const db = freshDb();
  assert.equal(latestUsageSnapshot(db), null);

  const snap = insertUsageSnapshot(db, {
    capturedAt: '2026-07-25T00:00:00.000Z',
    ok: true, available: true, subscriptionType: 'team',
    windows: { five_hour: { percent: 37, resetsAt: '2026-07-25T00:20:00.386209+00:00' } },
    buckets: [{ kind: 'weekly_scoped', percent: 90, severity: 'critical', scopeModel: 'Fable', isActive: true }],
  });
  assert.equal(snap.id, 1);
  assert.equal(snap.ok, true);
  assert.equal(snap.available, true);
  assert.equal(snap.subscriptionType, 'team');
  assert.equal(snap.windows.five_hour.percent, 37);
  assert.equal(snap.buckets[0].scopeModel, 'Fable');
  assert.equal(snap.error, null);

  // failures are recorded too — a gap in the series is itself the signal
  const bad = insertUsageSnapshot(db, { ok: false, error: 'probe exited 1' });
  assert.equal(bad.ok, false);
  assert.equal(bad.available, false);
  assert.deepEqual(bad.windows, {});
  assert.deepEqual(bad.buckets, []);
  assert.equal(bad.error, 'probe exited 1');

  assert.equal(listUsageSnapshots(db).length, 2);
  assert.equal(latestUsageSnapshot(db).ok, false); // newest first
  assert.equal(listUsageSnapshots(db, { okOnly: true }).length, 1);
  assert.equal(latestUsageSnapshot(db, { okOnly: true }).id, 1);

  for (let i = 0; i < 8; i++) insertUsageSnapshot(db, { ok: true, available: true });
  assert.equal(pruneUsageSnapshots(db, 3), 7);
  const kept = listUsageSnapshots(db);
  assert.equal(kept.length, 3);
  assert.deepEqual(kept.map((s) => s.id), [10, 9, 8]);
});

test('run_usage: delta computed per window, upsert, median aggregate', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  const r = insertRun(db, { jobId: job.id, status: 'running', trigger: 'schedule' });

  // before-only (launch): no delta yet
  const pending = recordRunUsage(db, { runId: r.id, jobId: job.id, beforePct: { five_hour: 10, seven_day: 50 }, afterPct: {} });
  assert.deepEqual(pending.deltaPct, {});

  // after (finish) upserts the same row, and a window missing from `before`
  // yields no delta rather than a bogus one
  const done = recordRunUsage(db, {
    runId: r.id, jobId: job.id,
    beforePct: { five_hour: 10, seven_day: 50 },
    afterPct: { five_hour: 12.5, seven_day: 51, weekly_scoped: 90 },
  });
  assert.deepEqual(done.deltaPct, { five_hour: 2.5, seven_day: 1 });
  assert.equal(done.beforePct.five_hour, 10);
  assert.ok(done.sampledAt);
  assert.equal(listRuns(db, { jobId: job.id }).length, 1); // upsert, not a second row

  // median over three samples ignores the outlier a concurrent run would create
  for (const [before, after] of [[0, 3], [0, 40]]) {
    const rn = insertRun(db, { jobId: job.id, status: 'ok', trigger: 'schedule' });
    recordRunUsage(db, { runId: rn.id, jobId: job.id, beforePct: { five_hour: before }, afterPct: { five_hour: after } });
  }
  const agg = avgDeltaForJob(db, job.id);
  assert.equal(agg.samples, 3);
  assert.equal(agg.median.five_hour, 3); // [2.5, 3, 40]
  assert.deepEqual(avgDeltaForJob(db, 'no-such-job'), { samples: 0, median: {} });
});

test('reopening a db with usage tables is idempotent', () => {
  const dir = tmpData();
  const path = join(dir, 'usage.db');
  const db = openDb(path);
  insertUsageSnapshot(db, { ok: true, available: true, subscriptionType: 'team' });
  db.close();

  const again = openDb(path);
  assert.equal(listUsageSnapshots(again).length, 1);
  assert.equal(latestUsageSnapshot(again).subscriptionType, 'team');
});

test('migration: v1 flat-column db folds into params + meta', () => {
  const dir = tmpData();
  const path = join(dir, 'legacy.db');
  const raw = openSqlite(path);
  raw.exec(`
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'claude',
      prompt TEXT, command TEXT, cwd TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT 'default', permMode TEXT NOT NULL DEFAULT 'default',
      extraArgs TEXT NOT NULL DEFAULT '', schedule TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1, timeoutMin INTEGER NOT NULL DEFAULT 60,
      retryCount INTEGER NOT NULL DEFAULT 0, retryDelayMin INTEGER NOT NULL DEFAULT 5,
      notify TEXT NOT NULL DEFAULT 'failure', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
    );
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, jobId TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
      startedAt TEXT, finishedAt TEXT, exitCode INTEGER, durationMs INTEGER,
      logPath TEXT, sessionId TEXT, progress TEXT, createdAt TEXT NOT NULL
    );
    INSERT INTO jobs (id, name, type, prompt, model, permMode, extraArgs, cwd, schedule, createdAt, updatedAt)
      VALUES ('j1', 'old claude', 'claude', 'fix bugs', 'sonnet', 'auto', '-x', '/tmp', '{"type":"cron","expr":"0 9 * * *"}', 't', 't');
    INSERT INTO jobs (id, name, type, command, cwd, schedule, createdAt, updatedAt)
      VALUES ('j2', 'old cmd', 'command', 'echo hi', '/tmp', '{"type":"cron","expr":"0 9 * * *"}', 't', 't');
    INSERT INTO runs (id, jobId, status, trigger, sessionId, createdAt) VALUES ('r1', 'j1', 'ok', 'manual', 'sess-old', 't');
    INSERT INTO runs (id, jobId, status, trigger, createdAt) VALUES ('r2', 'j2', 'ok', 'manual', 't');
  `);
  raw.close();

  const db = openDb(path);
  const j1 = getJob(db, 'j1');
  assert.deepEqual(j1.params, { prompt: 'fix bugs', model: 'sonnet', permMode: 'auto', extraArgs: '-x' });
  assert.deepEqual(getJob(db, 'j2').params, { command: 'echo hi' });
  assert.deepEqual(getRun(db, 'r1').meta, { sessionId: 'sess-old' });
  assert.equal(getRun(db, 'r2').meta, null);
  // reopening doesn't double-migrate
  db.close();
  const again = openDb(path);
  assert.deepEqual(getJob(again, 'j1').params.model, 'sonnet');
});

test('migration: a db written before beadOutcome existed keeps working, with NULL meaning "not recorded"', () => {
  // The live-path risk this bead carries (claude-scheduler-dc9): `CREATE TABLE
  // IF NOT EXISTS` does nothing to a runs table that already exists, so every
  // installed database reaches the new column only through the ALTER. A row
  // written before it must still read, and must not acquire a fabricated
  // outcome — NULL is the honest value for "nobody recorded what became of the
  // bead", and for every run that was never a bead run.
  const dir = tmpData();
  const path = join(dir, 'pre-outcome.db');
  const raw = openSqlite(path);
  raw.exec(`
    CREATE TABLE runs (
      id TEXT PRIMARY KEY, jobId TEXT NOT NULL, status TEXT NOT NULL, trigger TEXT NOT NULL,
      startedAt TEXT, finishedAt TEXT, exitCode INTEGER, durationMs INTEGER,
      logPath TEXT, meta TEXT, progress TEXT, createdAt TEXT NOT NULL
    );
    INSERT INTO runs (id, jobId, status, trigger, exitCode, logPath, meta, createdAt)
      VALUES ('old-1', 'j1', 'ok', 'schedule', 0, '/tmp/old.log', '{"sessionId":"sess-old"}', '2026-01-01T00:00:00.000Z');
  `);
  raw.close();

  const db = openDb(path);
  assert.ok(db.pragma('table_info(runs)').some((c) => c.name === 'beadOutcome'), 'the ALTER never ran');

  const old = getRun(db, 'old-1');
  assert.equal(old.beadOutcome, null, 'an old row must not be given an outcome it never had');
  // …and the rest of the row is untouched by the migration.
  assert.equal(old.status, 'ok');
  assert.equal(old.exitCode, 0);
  assert.equal(old.logPath, '/tmp/old.log');
  assert.deepEqual(old.meta, { sessionId: 'sess-old' });
  assert.equal(listRuns(db, { jobId: 'j1' }).length, 1, 'listRuns still reads the table');

  // The column is writable on that same old row, and reopening does not
  // re-run the ALTER (which would throw "duplicate column name").
  updateRun(db, 'old-1', { beadOutcome: 'handed-back' });
  db.close();
  const again = openDb(path);
  assert.equal(getRun(again, 'old-1').beadOutcome, 'handed-back');
});

test('BEAD_OUTCOMES round-trips through the run row, and only through the outcome column', () => {
  const db = freshDb();
  const job = createJob(db, validJob());
  for (const outcome of BEAD_OUTCOMES) {
    const r = insertRun(db, { jobId: job.id, status: 'ok', trigger: 'beads' });
    assert.equal(r.beadOutcome, null, 'a fresh run row starts with no outcome');
    updateRun(db, r.id, { beadOutcome: outcome });
    const got = getRun(db, r.id);
    assert.equal(got.beadOutcome, outcome);
    assert.equal(got.status, 'ok', 'the outcome must not be smuggled into status');
    assert.equal(got.meta, null, 'nor into meta, which is the runner\'s namespace');
  }
});

// --- projects + task_leases (M4a) ---------------------------------------

test('project CRUD round-trip: config parsed, state defaults to the pending airlock', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'repo', path: '/repos/one', config: { autoLabel: 'unattended' } });

  // Discovery may only ever produce 'pending'; nothing polls or runs until a
  // human activates it. The default is the safety property, so assert it.
  assert.equal(p.state, 'pending');
  assert.deepEqual(p.config, { autoLabel: 'unattended' });
  assert.equal(p.beadsDir, null, 'beadsDir stays unknown until bd where reports it');
  assert.equal(p.lastPollOk, null);

  const upd = updateProject(db, p.id, {
    state: 'active', beadsDir: '/repos/one/.beads', bdVersion: 'bd version 1.1.0 (Homebrew)',
    lastPollOk: true, config: { autoLabel: 'unattended', maxConcurrent: 2 },
  });
  assert.equal(upd.state, 'active');
  assert.equal(upd.beadsDir, '/repos/one/.beads');
  assert.equal(upd.lastPollOk, true);
  assert.equal(upd.config.maxConcurrent, 2);

  assert.equal(getProjectByPath(db, '/repos/one').id, p.id);
  assert.equal(listProjects(db, { state: 'active' }).length, 1);
  assert.equal(listProjects(db, { state: 'pending' }).length, 0);

  deleteProject(db, p.id);
  assert.equal(getProject(db, p.id), null);
});

test('lease is the lock: two poll cycles cannot both take one bead', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });

  assert.equal(acquireLease(db, { projectId: p.id, beadId: 'sp-1' }), true);
  // The second caller must lose. This — not `bd update --claim` — is what
  // actually prevents double-running a bead.
  assert.equal(acquireLease(db, { projectId: p.id, beadId: 'sp-1' }), false);
  assert.equal(getLease(db, p.id, 'sp-1').state, 'held');

  // A different bead is unaffected, and so is the same bead in another project.
  assert.equal(acquireLease(db, { projectId: p.id, beadId: 'sp-2' }), true);
  const other = createProject(db, { name: 'r2', path: '/r2' });
  assert.equal(acquireLease(db, { projectId: other.id, beadId: 'sp-1' }), true);
});

test('a released lease is retryable; a done one does not resurrect', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });

  acquireLease(db, { projectId: p.id, beadId: 'sp-1' });
  // A failed / stopped / never-launched run frees the bead for a later poll.
  releaseLease(db, p.id, 'sp-1');
  assert.equal(getLease(db, p.id, 'sp-1').state, 'released');
  assert.ok(getLease(db, p.id, 'sp-1').releasedAt);
  assert.equal(acquireLease(db, { projectId: p.id, beadId: 'sp-1' }), true, 'retry after failure');

  completeLease(db, p.id, 'sp-1');
  assert.equal(getLease(db, p.id, 'sp-1').state, 'done');
  // A closed bead stops appearing in `bd ready`, so re-acquiring is harmless and
  // is the right answer if it ever were reopened.
  assert.equal(acquireLease(db, { projectId: p.id, beadId: 'sp-1' }), true);
});

test('runId is attached after launch, since the lease is taken before it exists', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });
  acquireLease(db, { projectId: p.id, beadId: 'sp-1' });
  assert.equal(getLease(db, p.id, 'sp-1').runId, null);

  attachLeaseRun(db, p.id, 'sp-1', 'run-9');
  assert.equal(getLease(db, p.id, 'sp-1').runId, 'run-9');
  assert.equal(listLeases(db, { projectId: p.id, state: 'held' }).length, 1);
});

test('a daemon crash leaves held leases; boot releases them', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });
  acquireLease(db, { projectId: p.id, beadId: 'sp-1' });
  acquireLease(db, { projectId: p.id, beadId: 'sp-2' });
  completeLease(db, p.id, 'sp-2');

  // Same role as failOrphanRuns: a held lease with no live run would otherwise
  // wedge that bead forever.
  assert.equal(releaseOrphanLeases(db), 1);
  assert.equal(getLease(db, p.id, 'sp-1').state, 'released');
  assert.equal(getLease(db, p.id, 'sp-2').state, 'done', 'finished leases are left alone');
});

test('deleting a project takes its leases with it', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });
  acquireLease(db, { projectId: p.id, beadId: 'sp-1' });
  deleteProject(db, p.id);
  assert.equal(listLeases(db, { projectId: p.id }).length, 0);
});

test('cleanupAll wipes projects and leases too', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });
  acquireLease(db, { projectId: p.id, beadId: 'sp-1' });
  setSetting(db, 'keepMe', 'yes');

  cleanupAll(db);
  assert.equal(listProjects(db).length, 0);
  assert.equal(listLeases(db).length, 0);
  assert.equal(getSetting(db, 'keepMe'), 'yes', 'settings survive a cleanup');
});

test('the hold and the switch survive a reopen, and an old database gains both columns', () => {
  const path = join(tmpData(), 'hold.db');
  let db = openDb(path);
  const p = createProject(db, { name: 'r', path: '/r' });
  assert.equal(p.heldAt, null);
  assert.equal(p.phoneMayUnhold, false);
  assert.equal(setProjectHold(db, p.id, '2026-12-18T10:00:00.000Z').heldAt, '2026-12-18T10:00:00.000Z');
  assert.equal(setPhoneMayUnhold(db, p.id, true).phoneMayUnhold, true);
  assert.equal(setProjectHold(db, 'nope', null), null);
  assert.equal(setPhoneMayUnhold(db, 'nope', true), null);
  db.close();
  db = openDb(path);
  const back = getProject(db, p.id);
  assert.equal(back.heldAt, '2026-12-18T10:00:00.000Z');
  assert.equal(back.phoneMayUnhold, true);
  db.close();

  // A database created before the two columns existed.
  const oldPath = join(tmpData(), 'old.db');
  const raw = openSqlite(oldPath);
  raw.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE,
    beadsDir TEXT, state TEXT NOT NULL DEFAULT 'pending', config TEXT NOT NULL DEFAULT '{}', bdVersion TEXT,
    lastPollAt TEXT, lastPollOk INTEGER, lastError TEXT, readyCount INTEGER, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL)`);
  raw.prepare("INSERT INTO projects (id, name, path, createdAt, updatedAt) VALUES ('p1','r','/old','t','t')").run();
  raw.close();
  const migrated = openDb(oldPath);
  const old = getProject(migrated, 'p1');
  assert.equal(old.heldAt, null);
  assert.equal(old.phoneMayUnhold, false);
});

test('updateProject cannot write heldAt or phoneMayUnhold', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'r', path: '/r' });
  const after = updateProject(db, p.id, { heldAt: '2026-12-18T10:00:00.000Z', phoneMayUnhold: true, name: 'r2' });
  assert.equal(after.name, 'r2');
  assert.equal(after.heldAt, null);
  assert.equal(after.phoneMayUnhold, false);
  const made = createProject(db, { name: 's', path: '/s', heldAt: 'x', phoneMayUnhold: true });
  assert.equal(made.heldAt, null);
  assert.equal(made.phoneMayUnhold, false);
});

// --- triage records ---
const tip = (n) => `sha${n}`;
function claim(db, projectId, n, extra = {}) {
  return claimTriage(db, { projectId, branch: `b${n}`, beadId: `bd-${n}`, tipSha: tip(n), beadRunId: `r${n}`, mode: 'shadow', ...extra });
}

test('a project with no triage row reads off, with no globs', () => {
  const db = freshDb();
  assert.deepEqual(getTriageSettings(db, 'p1'), {
    projectId: 'p1', mode: 'off', onSince: null, alwaysReview: [], maxFiles: null, maxLines: null, model: null,
  });
});

test('turning triage on stamps onSince; shadow to live keeps it; off clears it', () => {
  const db = freshDb();
  assert.equal(setTriageMode(db, 'p1', 'shadow', { at: '2026-01-01T00:00:00.000Z' }).onSince, '2026-01-01T00:00:00.000Z');
  const live = setTriageMode(db, 'p1', 'live', { at: '2026-02-02T00:00:00.000Z' });
  assert.equal(live.mode, 'live');
  assert.equal(live.onSince, '2026-01-01T00:00:00.000Z');
  const off = setTriageMode(db, 'p1', 'off', { at: '2026-03-03T00:00:00.000Z' });
  assert.equal(off.mode, 'off');
  assert.equal(off.onSince, null);
  assert.throws(() => setTriageMode(db, 'p1', 'bogus', { at: 'x' }));
  const s = setTriageSettings(db, 'p1', { alwaysReview: ['db/**'], maxFiles: 5 });
  assert.deepEqual(s.alwaysReview, ['db/**']);
  assert.equal(s.maxFiles, 5);
  assert.equal(setTriageSettings(db, 'p1', { maxLines: 9 }).maxFiles, 5);
});

test('one triage row per project, branch and tip', () => {
  const db = freshDb();
  const first = claim(db, 'p1', 1);
  assert.equal(first.state, 'triaging');
  assert.equal(claim(db, 'p1', 1), null);
  assert.ok(claim(db, 'p1', 2));
  const upd = updateTriage(db, first.id, { rules: { a: 1 }, reasons: ['x'], state: 'done' });
  assert.deepEqual(upd.rules, { a: 1 });
  assert.deepEqual(getTriage(db, first.id).reasons, ['x']);
  assert.equal(getTriage(db, 'nope'), null);
  assert.equal(latestTriage(db, 'p1', 'b1').id, first.id);
  assert.equal(findTriageJob(db, 'p1', 'bd-1'), null);
});

test('shadowResults counts only finished shadow rows the reviewer voted on', () => {
  const db = freshDb();
  const src = ['rules', 'fallback', 'reviewer', 'reviewer'];
  src.forEach((voteSource, i) => {
    const r = claim(db, 'p1', i);
    updateTriage(db, r.id, { voteSource, state: i === 3 ? 'triaging' : 'done' });
  });
  assert.equal(shadowResults(db, 'p1'), 1);
});

test('the shadow count survives turning the switch off', () => {
  const db = freshDb();
  setTriageMode(db, 'p1', 'shadow', { at: '2026-01-01T00:00:00.000Z' });
  const r = claim(db, 'p1', 1);
  updateTriage(db, r.id, { voteSource: 'reviewer', state: 'done' });
  setTriageMode(db, 'p1', 'off', { at: '2026-01-02T00:00:00.000Z' });
  assert.equal(shadowResults(db, 'p1'), 1);
});

test('triageMerges returns merges after a time, oldest first', () => {
  const db = freshDb();
  const mk = (n, mergedAt, outcome) => {
    const r = claim(db, 'p1', n);
    updateTriage(db, r.id, { state: 'done', outcome, oldHead: `o${n}`, newHead: `n${n}`, mergedAt });
  };
  mk(1, '2026-01-03T00:00:00.000Z', 'auto-merged');
  mk(2, '2026-01-01T00:00:00.000Z', 'owner-merged');
  mk(3, '2026-01-02T00:00:00.000Z', 'review');
  const r4 = claim(db, 'p1', 4);
  updateTriage(db, r4.id, { oldHead: 'o4', newHead: 'n4', mergedAt: '2025-12-01T00:00:00.000Z', outcome: 'auto-merged' });
  const out = triageMerges(db, 'p1', { sinceIso: '2026-01-01T00:00:00.000Z' });
  assert.deepEqual(out, [
    { oldHead: 'o2', newHead: 'n2', mergedAt: '2026-01-01T00:00:00.000Z' },
    { oldHead: 'o1', newHead: 'n1', mergedAt: '2026-01-03T00:00:00.000Z' },
  ]);
});

test('listTriage filters and orders newest first', () => {
  const db = freshDb();
  const a = claim(db, 'p1', 1);
  const b = claim(db, 'p1', 2);
  claim(db, 'p2', 3);
  updateTriage(db, a.id, { outcome: 'waiting' });
  assert.deepEqual(listTriage(db, { projectId: 'p1' }).map((r) => r.id), [b.id, a.id]);
  assert.deepEqual(listTriage(db, { outcome: 'waiting' }).map((r) => r.id), [a.id]);
  assert.equal(listTriage(db, { limit: 1 }).length, 1);
});

test('findTriageJob matches kind, project and bead', () => {
  const db = freshDb();
  const mk = (params) => createJob(db, { ...validJob(), params });
  const j = mk({ prompt: 'x', _kind: 'triage', _projectId: 'p1', _triage: { beadId: 'bd-1' } });
  mk({ prompt: 'x', _kind: 'other', _projectId: 'p1', _triage: { beadId: 'bd-2' } });
  assert.equal(findTriageJob(db, 'p1', 'bd-1').id, j.id);
  assert.equal(findTriageJob(db, 'p2', 'bd-1'), null);
  assert.equal(findTriageJob(db, 'p1', 'bd-2'), null);
});

test('deleting a project removes its triage rows and settings, and so does cleanupAll', () => {
  const db = freshDb();
  const p = createProject(db, { name: 'tri', path: '/tri' });
  const seed = () => { setTriageMode(db, p.id, 'shadow', { at: 'x' }); claim(db, p.id, 1); };
  seed();
  deleteProject(db, p.id);
  assert.equal(listTriage(db, { projectId: p.id }).length, 0);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
  seed();
  cleanupAll(db);
  assert.equal(listTriage(db, {}).length, 0);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
});

test('the switch and the rows survive a reopen of a file database', () => {
  const path = join(tmpData(), 'triage.db');
  const db = openDb(path);
  setTriageMode(db, 'p1', 'live', { at: '2026-01-01T00:00:00.000Z' });
  const r = claim(db, 'p1', 1);
  updateTriage(db, r.id, { reasons: ['ok'] });
  db.close();
  const again = openDb(path);
  assert.equal(getTriageSettings(again, 'p1').mode, 'live');
  assert.deepEqual(getTriage(again, r.id).reasons, ['ok']);
});
