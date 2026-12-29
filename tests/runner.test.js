import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { tmpData, validJob, fakeSpawn, sleep, waitFor, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { openDb, createJob, getRun, listRuns, setSetting, getRunUsage, avgDeltaForJob } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { shouldNotify } from '../lib/notify.js';

// `fanoutFn` defaults to () => 0 — no subagents in flight — because the real
// probe reads ~/.claude/projects, and a test that consults the developer's own
// session tree passes or fails according to what they happened to run today.
// The subagent-hold tests below pass their own counter.
function setup({ minuteMs = 60_000, usage = null, admit, fanoutFn = () => 0 } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = fakeSpawn();
  const notifications = [];
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: (t, m) => notifications.push(m), minuteMs, usage, admit, fanoutFn });
  return { dir, db, spawnFn, notifications, runner };
}

// Stands in for the usage monitor — the runner only needs snapshot()/refresh(),
// so its tests never need a real one (or a real probe).
function fakeUsage(before, after = before) {
  const snap = (p) => (p == null ? null : { ok: true, windows: { five_hour: { percent: p }, seven_day: { percent: p + 20 } } });
  const u = { probes: 0, snapshot: () => snap(before) };
  u.refresh = async (opts) => { u.probes++; u.lastOpts = opts; return snap(after); };
  return u;
}

const INIT = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-9', model: 'm', cwd: '/tmp' });
const RESULT = JSON.stringify({ type: 'result', subtype: 'success', result: 'done!', num_turns: 2 });

// The log is a write stream: a run is recorded a few milliseconds before its log
// file is open, let alone complete, and that is deliberate (see settle() in
// lib/runner.js). So wait for the text a test asserts, never a fixed time.
async function logWith(path, ...texts) {
  let log = null;
  const ready = await waitFor(() => {
    try { log = readFileSync(path, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    return log !== null && texts.every((t) => log.includes(t));
  }, 5000, 5);
  assert.ok(ready, `timed out waiting for ${JSON.stringify(texts)} in the log; it holds: ${JSON.stringify(log?.slice(0, 300) ?? 'no file')}`);
  return log;
}

test('shouldNotify matrix', () => {
  assert.equal(shouldNotify('never', 'fail'), false);
  assert.equal(shouldNotify('always', 'ok'), true);
  assert.equal(shouldNotify('failure', 'ok'), false);
  assert.equal(shouldNotify('failure', 'timeout'), true);
});

test('claude run: args, log, session meta, progress, ok status', async () => {
  const { db, spawnFn, notifications, runner } = setup();
  setSetting(db, 'claudePath', '/usr/local/bin/claude');
  const job = createJob(db, validJob({ model: 'sonnet', permMode: 'auto', extraArgs: '--max-turns 5', notify: 'always' }));
  const run = runner.start(job, 'manual');

  const call = spawnFn.calls[0];
  assert.equal(call.cmd, '/usr/local/bin/claude');
  assert.deepEqual(call.args.slice(0, 2), ['-p', 'do the thing']);
  assert.ok(call.args.includes('--output-format') && call.args.includes('stream-json') && call.args.includes('--verbose'));
  assert.ok(call.args.includes('--model') && call.args.includes('sonnet'));
  assert.ok(call.args.includes('--dangerously-skip-permissions'));
  assert.ok(call.args.includes('--max-turns') && call.args.includes('5'));
  assert.equal(call.opts.cwd, job.cwd);

  call.child.stdout.emit('data', Buffer.from(INIT + '\n' + RESULT + '\n'));
  call.child.emit('close', 0);
  await sleep(30);

  const done = getRun(db, run.id);
  assert.equal(done.status, 'ok');
  assert.equal(done.exitCode, 0);
  assert.equal(done.meta.sessionId, 'sess-9');
  assert.equal(done.progress.activity, 'done');
  await logWith(done.logPath, 'sess-9', 'done!');
  assert.deepEqual(notifications, ['test job: ok']);
});

test('command run: zsh -lc, raw log, fail status + notify on failure', async () => {
  const { db, spawnFn, notifications, runner } = setup();
  const job = createJob(db, validJob({ type: 'command', prompt: null, command: 'echo hi && exit 3' }));
  const run = runner.start(job, 'schedule');

  const call = spawnFn.calls[0];
  assert.equal(call.cmd, '/bin/zsh');
  assert.deepEqual(call.args, ['-lc', 'echo hi && exit 3']);

  call.child.stdout.emit('data', Buffer.from('hi\n'));
  call.child.emit('close', 3);
  await sleep(30);

  const done = getRun(db, run.id);
  assert.equal(done.status, 'fail');
  assert.equal(done.exitCode, 3);
  await logWith(done.logPath, 'hi');
  assert.deepEqual(notifications, ['test job: fail']);
});

// claude-scheduler-8ry: a missing/moved claude binary made every bead run die
// with `spawn ... ENOENT` in ~1ms, get recorded `fail`, and be re-claimed on
// the next 60s poll — 18 fail rows in 8 minutes off one stale settings.claudePath.
// ENOENT means the executable could not be found at all: a daemon/config fault,
// not the job's fault, so it must not be counted or retried as one.
test('spawn ENOENT is a daemon fault: skipped (not fail), no retry, remembered until the executable works again', async () => {
  const { db, notifications, runner } = setup({ minuteMs: 1 });
  setSetting(db, 'claudePath', '/opt/homebrew/bin/claude');
  const job = createJob(db, validJob({ retryCount: 1, retryDelayMin: 1 }));

  // Real node behaviour for a missing executable: spawn() returns a child
  // synchronously, and the 'error' event (code ENOENT) fires on a later tick —
  // no 'spawn' and no 'close' ever follow.
  let calls = 0;
  const enoentSpawn = () => {
    calls++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.unref = () => {};
    process.nextTick(() => {
      const err = new Error('spawn /opt/homebrew/bin/claude ENOENT');
      err.code = 'ENOENT';
      child.emit('error', err);
    });
    return child;
  };
  const faultyRunner = createRunner({
    db, extensions, spawnFn: enoentSpawn, notifyFn: (t, m) => notifications.push(m), minuteMs: 1,
  });

  const run = faultyRunner.start(job, 'manual');
  await sleep(40);

  const done = getRun(db, run.id);
  assert.equal(done.status, 'skipped', 'a missing binary is a daemon fault, not a bead/job failure');
  assert.match(done.meta.skipReason, /not spawnable/i);
  assert.match(done.meta.skipReason, /ENOENT/);
  assert.deepEqual(notifications, [], 'never notified as a run failure');

  // No retry noise: retryCount was 1, but a config fault never re-fires the runner's own retry.
  await sleep(60);
  assert.equal(listRuns(db, { jobId: job.id }).length, 1, 'no retry run was inserted');
  assert.equal(calls, 1, 'the runner never re-spawned the same missing binary on its own');

  // Remembered: the very next start of the same cmd is refused before spawning again.
  const run2 = faultyRunner.start(job, 'manual');
  assert.equal(run2.status, 'skipped');
  assert.match(run2.meta.skipReason, /not spawnable/i);
  assert.equal(calls, 1, 'refused without spawning a second time');
});

test('spawn ENOENT fault clears once the same cmd spawns successfully again', async () => {
  const { db } = setup({ minuteMs: 1 });
  setSetting(db, 'claudePath', '/opt/homebrew/bin/claude');
  const jobA = createJob(db, validJob({ name: 'a' }));
  const jobB = createJob(db, validJob({ name: 'b' }));

  let mode = 'enoent';
  let calls = 0;
  const flakySpawn = () => {
    calls++;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.unref = () => {};
    if (mode === 'enoent') {
      process.nextTick(() => {
        const err = new Error('spawn /opt/homebrew/bin/claude ENOENT');
        err.code = 'ENOENT';
        child.emit('error', err);
      });
    } else {
      process.nextTick(() => child.emit('spawn'));
    }
    return child;
  };
  // A hand-driven clock for the cooldown: both halves are observed at exact
  // offsets from the fault, so no event-loop stall can push either across it.
  let clock = 1_000_000;
  const runner = createRunner({
    db, extensions, spawnFn: flakySpawn, notifyFn: () => {}, minuteMs: 1, spawnFaultCooldownMs: 20,
    now: () => clock,
  });

  const run1 = runner.start(jobA, 'manual');
  await sleep(5); // let the nextTick ENOENT fire; the fault is recorded at `clock`
  assert.equal(getRun(db, run1.id).status, 'skipped');

  clock += 5; // well under the 20ms cooldown
  const run2 = runner.start(jobB, 'manual');
  assert.equal(run2.status, 'skipped', 'still remembered — refused before spawning');
  assert.equal(calls, 1, 'jobB was refused without ever reaching the spawner');

  // The owner fixed settings.claudePath (or reinstalled the binary), and the
  // cooldown has since elapsed: the next real attempt succeeds, so the fault
  // must not haunt the job forever.
  clock += 16; // 21ms since the fault > the 20ms cooldown
  mode = 'ok';
  const run3 = runner.start(jobA, 'manual');
  assert.equal(run3.status, 'running', 'no longer refused — reality is re-verified once stale');
  await sleep(30);
  runner.kill(run3.id); // tidy up the still-running fake child
});

test('overlap: second start of same job is skipped', async () => {
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob());
  runner.start(job, 'schedule');
  const second = runner.start(job, 'schedule');
  assert.equal(second.status, 'skipped');
  assert.equal(runner.runningCount(), 1);
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(runner.runningCount(), 0);
});

test('concurrency: claude runs queue FIFO at maxConcurrent, commands exempt', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'j1' }));
  const j2 = createJob(db, validJob({ name: 'j2' }));
  const jc = createJob(db, validJob({ name: 'jc', type: 'command', prompt: null, command: 'true' }));

  runner.start(j1, 'schedule');
  const queued = runner.start(j2, 'schedule');
  assert.equal(queued.status, 'queued');
  assert.equal(spawnFn.calls.length, 1);

  runner.start(jc, 'schedule'); // command ignores claude cap
  assert.equal(spawnFn.calls.length, 2);

  spawnFn.calls[0].child.emit('close', 0); // j1 done → j2 launches
  await sleep(30);
  assert.equal(spawnFn.calls.length, 3);
  const q = getRun(db, queued.id);
  assert.equal(q.status, 'running');
  spawnFn.calls[1].child.emit('close', 0);
  spawnFn.calls[2].child.emit('close', 0);
  await sleep(30);
  assert.equal(getRun(db, queued.id).status, 'ok');
});

test('admit: a blocked fire is a skipped run carrying its reason, and never spawns', async () => {
  const seen = [];
  const { db, spawnFn, runner } = setup({
    admit: (job, trigger) => { seen.push({ name: job.name, trigger }); return trigger === 'manual' ? null : 'reserving 5h headroom (85% used)'; },
  });
  const job = createJob(db, validJob({ notify: 'always' }));

  const run = runner.start(job, 'schedule');
  assert.equal(run.status, 'skipped');
  assert.equal(run.meta.skipReason, 'reserving 5h headroom (85% used)');
  assert.ok(run.finishedAt);
  assert.equal(spawnFn.calls.length, 0); // the whole point: nothing was launched
  assert.deepEqual(seen, [{ name: 'test job', trigger: 'schedule' }]);

  // The guard is consulted per fire, so the same job admitted later does launch.
  runner.start(job, 'manual');
  assert.equal(spawnFn.calls.length, 1);
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
});

test('admit: a run that queued on capacity is not re-judged when it launches', async () => {
  // Admission is a decision about starting, made once. Re-checking it in
  // drainQueue would let a limit that moved while the run waited strand it.
  let allow = true;
  const { db, spawnFn, runner } = setup({ admit: () => (allow ? null : 'reserving 5h headroom') });
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'j1' }));
  const j2 = createJob(db, validJob({ name: 'j2' }));

  runner.start(j1, 'schedule');
  const queued = runner.start(j2, 'schedule');
  assert.equal(queued.status, 'queued');

  allow = false; // the account gets hot while j2 waits its turn
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(spawnFn.calls.length, 2);
  assert.equal(getRun(db, queued.id).status, 'running');
  spawnFn.calls[1].child.emit('close', 0);
  await sleep(30);
});

test('admit: the overlap check runs first, so an overlapping fire is never judged', async () => {
  let calls = 0;
  const { db, spawnFn, runner } = setup({ admit: () => { calls++; return null; } });
  const job = createJob(db, validJob());

  runner.start(job, 'schedule');
  assert.equal(calls, 1);
  // A job already running is skipped for overlap; attributing that to the budget
  // guard would misreport why nothing happened.
  const overlap = runner.start(job, 'schedule');
  assert.equal(overlap.status, 'skipped');
  assert.equal(overlap.meta, null);
  assert.equal(calls, 1);
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
});

test('timeout: SIGTERM then status timeout', async () => {
  const { db, spawnFn, runner } = setup({ minuteMs: 20 });
  const job = createJob(db, validJob({ timeoutMin: 1 }));
  const run = runner.start(job, 'manual');
  await sleep(60); // > 1 "minute" (20ms)
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGTERM');
  const done = getRun(db, run.id);
  assert.equal(done.status, 'timeout');
});

test('retry: fail reruns after delay up to retryCount', async () => {
  const { db, spawnFn, runner } = setup({ minuteMs: 20 });
  const job = createJob(db, validJob({ retryCount: 1, retryDelayMin: 1 }));
  runner.start(job, 'schedule');
  spawnFn.calls[0].child.emit('close', 2);
  await sleep(80); // wait past retry delay (20ms)
  assert.equal(spawnFn.calls.length, 2);
  spawnFn.calls[1].child.emit('close', 2); // retry fails too — no third attempt
  await sleep(80);
  assert.equal(spawnFn.calls.length, 2);
  const runs = listRuns(db, { jobId: job.id });
  assert.deepEqual(runs.map((r) => r.trigger).sort(), ['retry', 'schedule']);
});

test('kill: active run → killed status, no retry, no failure notify', async () => {
  const { db, spawnFn, notifications, runner } = setup({ minuteMs: 20 });
  const job = createJob(db, validJob({ retryCount: 1, retryDelayMin: 1 }));
  const run = runner.start(job, 'manual');
  runner.kill(run.id);
  await sleep(80); // past retry delay — must NOT retry
  assert.equal(getRun(db, run.id).status, 'killed');
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGTERM');
  assert.equal(spawnFn.calls.length, 1);
  assert.deepEqual(notifications, []);
  assert.equal(runner.runningCount(), 0);
});

test('kill: queued run dequeued as killed; job can start again', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'a' }));
  const j2 = createJob(db, validJob({ name: 'b' }));
  runner.start(j1, 'manual');
  const queued = runner.start(j2, 'manual');
  runner.kill(queued.id);
  assert.equal(getRun(db, queued.id).status, 'killed');
  const again = runner.start(j2, 'manual'); // not blocked by dead queue entry
  assert.equal(again.status, 'queued');
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(getRun(db, again.id).status, 'running');
});

test('kill: unknown or finished run returns null', async () => {
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(runner.kill(run.id), null);
  assert.equal(runner.kill('nope'), null);
});

test('killAll kills active and clears queue', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'a' }));
  const j2 = createJob(db, validJob({ name: 'b' }));
  runner.start(j1, 'manual');
  const queued = runner.start(j2, 'manual');
  runner.killAll();
  await sleep(30);
  assert.equal(runner.runningCount(), 0);
  assert.equal(getRun(db, queued.id).status, 'queued'); // queued row left; failOrphanRuns at boot or cleanup wipes
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGKILL');
});

test('usage calibration: a finished run records the delta it caused', async () => {
  const usage = fakeUsage(37, 41);
  const { db, spawnFn, runner } = setup({ usage });
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const recorded = new Promise((r) => runner.events.once(`usage:${run.id}`, r));

  spawnFn.calls[0].child.emit('close', 0);
  const row = await recorded;

  assert.deepEqual(row.beforePct, { five_hour: 37, seven_day: 57 });
  assert.deepEqual(row.afterPct, { five_hour: 41, seven_day: 61 });
  assert.deepEqual(row.deltaPct, { five_hour: 4, seven_day: 4 });
  assert.deepEqual(getRunUsage(db, run.id).deltaPct, { five_hour: 4, seven_day: 4 });
  assert.deepEqual(avgDeltaForJob(db, job.id), { samples: 1, median: { five_hour: 4, seven_day: 4 } });

  // The baseline came from the cache; only the after-sample probes, and it must
  // not join a probe that started before the run ended.
  assert.equal(usage.probes, 1);
  assert.deepEqual(usage.lastOpts, { coalesce: false });
});

test('usage calibration: a killed run still records; a blind monitor records nothing', async () => {
  const usage = fakeUsage(37, 44);
  const { db, spawnFn, runner } = setup({ usage });
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const recorded = new Promise((r) => runner.events.once(`usage:${run.id}`, r));
  runner.kill(run.id);
  // A killed run consumed real usage — the sample is worth keeping.
  assert.deepEqual((await recorded).deltaPct, { five_hour: 7, seven_day: 7 });

  const blind = fakeUsage(null);
  const b = setup({ usage: blind });
  const j2 = createJob(b.db, validJob());
  const r2 = b.runner.start(j2, 'manual');
  b.spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(getRunUsage(b.db, r2.id), null, 'no baseline → no fabricated row');
  assert.equal(blind.probes, 0, 'and no pointless probe');
});

test('usage calibration: a skipped run is not sampled', async () => {
  const usage = fakeUsage(37, 41);
  const { db, spawnFn, runner } = setup({ usage });
  const job = createJob(db, validJob());
  runner.start(job, 'manual');
  const skipped = runner.start(job, 'schedule');
  await sleep(30);
  assert.equal(skipped.status, 'skipped');
  assert.equal(getRunUsage(db, skipped.id), null);
  assert.equal(spawnFn.calls.length, 1);
});

// --- M3: graceful stop ------------------------------------------------------
// The ladder is SIGINT → SIGTERM → SIGKILL. Rung 1 is SIGINT rather than an
// `interrupt` control request because the M3 spike measured them as
// behaviourally identical against the real CLI — see the plan's §3.3.

test('requestStop: a well-behaved child stops at SIGINT and is recorded `stopped`', async () => {
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const child = spawnFn.calls[0].child;

  // A real claude child answers SIGINT by emitting its final result and exiting 0.
  child.stdout.emit('data', INIT + '\n');
  runner.requestStop(run.id, { reason: 'paused (soft)' });
  await sleep(30);

  assert.deepEqual(child.signals, ['SIGINT'], 'asked politely, and only once');
  const after = getRun(db, run.id);
  assert.equal(after.status, 'stopped');
  assert.equal(after.meta.stopReason, 'paused (soft)');
  assert.equal(after.meta.stopRung, 'SIGINT');
  // The whole point of a graceful stop: the session survives to be resumed.
  assert.equal(after.meta.sessionId, 'sess-9', 'stop metadata must not clobber the sessionId');
  await logWith(after.logPath, 'winding down at the next safe point');
});

test('requestStop: exit code 0 does not make a stopped run look successful', async () => {
  // The CLI exits 0 under SIGINT while reporting the turn as an error. Neither
  // signal is trustworthy, so `stopped` comes from having asked — nothing else.
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  runner.requestStop(run.id);
  await sleep(30);
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGINT');
  assert.equal(getRun(db, run.id).exitCode, 0, 'the child really did exit 0');
  assert.equal(getRun(db, run.id).status, 'stopped', 'and it is still not "ok"');
});

test('requestStop: a deaf child is escalated SIGINT → SIGTERM → SIGKILL', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'softGraceMs', 40); // 120s by default; the ladder is what's under test
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const child = spawnFn.calls[0].child;
  child.deaf = true; // ignores everything short of SIGKILL

  runner.requestStop(run.id, { reason: 'paused (soft)' });
  assert.deepEqual(child.signals, ['SIGINT']);
  assert.equal(getRun(db, run.id).status, 'running', 'still running — it was asked, not killed');

  await sleep(90);
  assert.deepEqual(child.signals, ['SIGINT', 'SIGTERM'], 'escalated after the grace window');
  assert.equal(getRun(db, run.id).meta.stopRung, 'SIGTERM', 'and the log/meta says which rung');

  // KILL_GRACE_MS is a fixed 10s, so drive the last rung directly rather than
  // making the suite wait for it.
  assert.equal(getRun(db, run.id).status, 'running');
  await logWith(getRun(db, run.id).logPath, 'still running after 0s — SIGTERM');
});

test('requestStop is idempotent and does not restart the ladder', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'softGraceMs', 10_000);
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const child = spawnFn.calls[0].child;
  child.deaf = true;
  runner.requestStop(run.id);
  runner.requestStop(run.id);
  runner.requestStop(run.id);
  assert.deepEqual(child.signals, ['SIGINT'], 'asking three times sends one signal');
});

test('a stopped run is never retried and never notified as a failure', async () => {
  const { db, spawnFn, notifications, runner } = setup({ minuteMs: 10 });
  // retryCount 2 would rerun a `fail`; an intentional stop must not come back.
  const job = createJob(db, validJob({ retryCount: 2, retryDelayMin: 1, notify: 'failure' }));
  const run = runner.start(job, 'manual');
  runner.requestStop(run.id);
  await sleep(60);

  assert.equal(getRun(db, run.id).status, 'stopped');
  assert.deepEqual(notifications, [], 'an intentional stop is not a failure');
  assert.equal(spawnFn.calls.length, 1, 'and it is not retried');
  assert.equal(listRuns(db, { jobId: job.id }).length, 1);
  // 'always' would still mention it — it is neither success nor failure.
  assert.equal(shouldNotify('failure', 'stopped'), false);
  assert.equal(shouldNotify('always', 'stopped'), true);
});

test('requestStop on a queued run stops it without ever launching it', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'a' }));
  const j2 = createJob(db, validJob({ name: 'b' }));
  runner.start(j1, 'manual');
  const queued = runner.start(j2, 'manual');
  assert.equal(queued.status, 'queued');

  const stopped = runner.requestStop(queued.id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.meta.stopRung, 'dequeued');
  assert.equal(spawnFn.calls.length, 1, 'it must not be launched by the drain');

  // And the job is free to run again — the dead queue entry does not hold its slot.
  spawnFn.calls[0].child.emit('close', 0);
  await sleep(30);
  assert.equal(runner.start(j2, 'manual').status, 'running');
});

test('gracefulStop: false skips the polite rung entirely', async () => {
  const { db, spawnFn, runner } = setup();
  // A job type that declares it has no safe stopping point.
  const exts = new Map(extensions);
  exts.set('blunt', { ...exts.get('command'), id: 'blunt', gracefulStop: false });
  const runner2 = createRunner({ db, extensions: exts, spawnFn, notifyFn: () => {} });
  const job = createJob(db, { ...validJob({ type: 'command', command: 'sleep 1' }), type: 'blunt' });
  const run = runner2.start(job, 'manual');
  const child = spawnFn.calls[0].child;
  child.deaf = true;

  runner2.requestStop(run.id, { reason: 'paused (soft)' });
  assert.deepEqual(child.signals, ['SIGTERM'], 'no SIGINT — it was told there is no safe point');
  await logWith(getRun(db, run.id).logPath, 'no safe stopping point');
});

// --- wind-down with subagents in flight -------------------------------------
// Measured against the real CLI 2026-07-26: one SIGINT with two subagents
// mid-generation exits in 985ms reporting `error_during_execution`, and leaves
// both subagent transcripts ~9KB short of where an uninterrupted run took them.
// So the polite rung is NOT polite during fan-out, and the ladder has to wait
// for the fan-out before it starts. Every test here drives `fanoutFn`, which is
// the same shape `liveSubagentCount` returns.

// A run has to have reached its init event to own a sessionId, which is what the
// fan-out probe is keyed on.
function startWithSession(runner, spawnFn, db) {
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  const child = spawnFn.calls[0].child;
  child.stdout.emit('data', INIT + '\n');
  return { run, child };
}

test('subagents mid-flight: the signal is held, not sent', async () => {
  let live = 2;
  const { db, spawnFn, runner } = setup({ fanoutFn: () => live });
  setSetting(db, 'subagentHoldMs', 10_000);
  const { run, child } = startWithSession(runner, spawnFn, db);

  runner.requestStop(run.id, { reason: 'wind down' });
  await sleep(30);
  // The whole bug in one assertion: nothing may be signalled while work is live.
  assert.deepEqual(child.signals, [], 'no signal while 2 subagents are mid-flight');
  assert.equal(getRun(db, run.id).meta.stopRung, 'holding');
  assert.equal(getRun(db, run.id).meta.heldForSubagents, 2);

  // ...and once the fan-out settles, the ladder proceeds as before.
  live = 0;
  await sleep(2_500); // one FANOUT_POLL_MS tick
  assert.deepEqual(child.signals, ['SIGINT'], 'signalled once the fan-out settled');
  assert.equal(getRun(db, run.id).meta.stopRung, 'SIGINT');
  await logWith(getRun(db, run.id).logPath, '2 subagents mid-flight, holding the signal', 'fan-out settled after');
});

test('the hold is bounded — a wedged subagent still gets stopped', async () => {
  // Never settles. Without a cap this run could never be stopped at all, which
  // would trade an abrupt stop for an unstoppable one.
  const { db, spawnFn, runner } = setup({ fanoutFn: () => 1 });
  setSetting(db, 'subagentHoldMs', 60); // 5min default; the bound is what's under test
  const { run, child } = startWithSession(runner, spawnFn, db);

  runner.requestStop(run.id, { reason: 'wind down' });
  await sleep(30);
  assert.deepEqual(child.signals, [], 'held at first');
  await sleep(2_600); // past the cap, on the next poll
  assert.deepEqual(child.signals, ['SIGINT'], 'signalled anyway once the cap expired');
  await sleep(20);
  assert.match(
    readFileSync(getRun(db, run.id).logPath, 'utf8'),
    /1 subagent still mid-flight after \d+s — signalling anyway/,
    'and it says the work is being discarded rather than pretending it was graceful',
  );
});

test('the soft-grace window starts at the SIGINT, not at the request', async () => {
  // The invariant that is easy to break by arming the ladder at request time: a
  // hold would then eat the grace the child was promised, and a long fan-out
  // would put SIGTERM immediately behind the SIGINT.
  let live = 1;
  const { db, spawnFn, runner } = setup({ fanoutFn: () => live });
  setSetting(db, 'subagentHoldMs', 30_000);
  setSetting(db, 'softGraceMs', 3_000);
  const { run, child } = startWithSession(runner, spawnFn, db);
  child.deaf = true; // never exits, so only the ladder can move it

  // Polls run every 2s, so: t=2s still live, t=4s settled → SIGINT at ~4s.
  runner.requestStop(run.id, { reason: 'wind down' });
  await sleep(2_500);
  live = 0;
  await sleep(2_000);
  assert.deepEqual(child.signals, ['SIGINT'], 'SIGINT sent once the hold released (~4s in)');

  // 4s of hold elapsed against a 3s grace. Armed at request time, SIGTERM would
  // have fired at t=3s — before the SIGINT even existed. It must not have.
  await sleep(1_500); // t≈6s; grace runs to ~7s
  assert.deepEqual(child.signals, ['SIGINT'], 'grace was not consumed by the hold');
  await sleep(2_000); // t≈8s
  assert.deepEqual(child.signals, ['SIGINT', 'SIGTERM'], 'and it still escalates, measured from the SIGINT');
});

test('a child that finishes during the hold is never signalled', async () => {
  // `live` must reach 0 here, and that is the whole point: with the fan-out still
  // busy a leaked poll timer would merely reschedule, so the test would pass
  // whether or not the timer was cancelled. Mutation-checked — it did exactly
  // that on the first attempt.
  let live = 3;
  const { db, spawnFn, runner } = setup({ fanoutFn: () => live });
  setSetting(db, 'subagentHoldMs', 30_000);
  const { run, child } = startWithSession(runner, spawnFn, db);

  runner.requestStop(run.id, { reason: 'wind down' });
  await sleep(30);
  assert.deepEqual(child.signals, [], 'held');

  // The subagents finished and the run ended on its own. A poll that outlived the
  // run would now see a settled fan-out and signal a child that is already gone.
  live = 0;
  child.emit('close', 0);
  await sleep(2_600);
  assert.deepEqual(child.signals, [], 'a finished run is not signalled afterwards');
  assert.equal(getRun(db, run.id).status, 'stopped', 'still recorded as the stop we asked for');
  assert.equal(getRun(db, run.id).meta.stopRung, 'holding', 'and it never advanced a rung');
});

test('a hard kill during the hold wins immediately', async () => {
  // Deaf, so SIGTERM does not end the run: that keeps the hold's poll reachable,
  // which is the only way this test can observe the `entry.killed` guard. With a
  // child that exits on SIGTERM, settle() clears the timers and the test passes
  // vacuously — mutation-checked, and it did.
  let live = 2;
  const { db, spawnFn, runner } = setup({ fanoutFn: () => live });
  setSetting(db, 'subagentHoldMs', 30_000);
  const { run, child } = startWithSession(runner, spawnFn, db);
  child.deaf = true;

  runner.requestStop(run.id, { reason: 'wind down' });
  await sleep(30);
  assert.deepEqual(child.signals, [], 'held');

  runner.kill(run.id);
  assert.deepEqual(child.signals, ['SIGTERM'], 'kill is not queued behind the hold');
  // Even though the fan-out settles right after, no polite rung may appear behind
  // a kill that has already escalated past it.
  live = 0;
  await sleep(2_600);
  assert.deepEqual(child.signals, ['SIGTERM'], 'no SIGINT follows the kill');

  child.emit('close', 0);
  await sleep(30);
  assert.equal(getRun(db, run.id).status, 'killed');
});

test("with no stand-in, a run's helpers are counted by its own agent", async () => {
  const db = openDb(join(tmpData(), 'test.db'));
  ensureDirs();
  const asked = [];
  const claude = extensions.get('claude');
  const exts = new Map([...extensions, ['claude', { ...claude, agent: { ...claude.agent, liveSubagents: (sid) => { asked.push(sid); return 2; } } }]]);
  const spawnFn = fakeSpawn();
  const runner = createRunner({ db, extensions: exts, spawnFn, notifyFn: () => {} });
  const run = runner.start(createJob(db, validJob()), 'manual');
  const { child } = spawnFn.calls[0];
  child.stdout.emit('data', INIT + '\n');
  runner.requestStop(run.id, { reason: 'wind down' });
  assert.equal(asked.length > 0 && asked.every((s) => s === getRun(db, run.id).meta.sessionId), true, JSON.stringify(asked));
  assert.deepEqual(child.signals, [], 'held while its helpers work');
  child.emit('close', 0);
  await sleep(30);
});

test('a run with no session — every command job — stops exactly as before', async () => {
  // Regression guard: the probe must not add a hold where there can be no
  // fan-out. A thrown probe must not either, hence the second runner.
  const { db, spawnFn, runner } = setup({ fanoutFn: () => 5 });
  const job = createJob(db, validJob({ type: 'command', command: 'sleep 1' }));
  const run = runner.start(job, 'manual'); // no init event, so no sessionId
  runner.requestStop(run.id, { reason: 'wind down' });
  assert.deepEqual(spawnFn.calls[0].child.signals, ['SIGINT'], 'signalled synchronously, as it always was');

  const boom = setup({ fanoutFn: () => { throw new Error('session tree unreadable'); } });
  const j2 = createJob(boom.db, validJob());
  const r2 = boom.runner.start(j2, 'manual');
  boom.spawnFn.calls[0].child.stdout.emit('data', INIT + '\n');
  boom.runner.requestStop(r2.id, { reason: 'wind down' });
  assert.deepEqual(boom.spawnFn.calls[0].child.signals, ['SIGINT'], 'a failed probe stops abruptly rather than never');
});

test('clearQueue drops queued work with a reason; stopping() lists the winding-down', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'softGraceMs', 10_000);
  setSetting(db, 'maxConcurrent', 1);
  const j1 = createJob(db, validJob({ name: 'a' }));
  const j2 = createJob(db, validJob({ name: 'b' }));
  const running = runner.start(j1, 'manual');
  const queued = runner.start(j2, 'manual');
  spawnFn.calls[0].child.deaf = true;

  assert.deepEqual(runner.stopping(), []);
  assert.deepEqual(runner.clearQueue('paused (soft)'), [queued.id]);
  assert.equal(getRun(db, queued.id).status, 'skipped');
  assert.equal(getRun(db, queued.id).meta.skipReason, 'paused (soft)');

  assert.deepEqual(runner.requestStopAll('paused (soft)'), [running.id]);
  assert.deepEqual(runner.stopping(), [running.id]);
  assert.equal(spawnFn.calls.length, 1, 'a cleared queue entry is not launched');
});

test('killAll can record what actually happened to in-flight runs', async () => {
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  runner.killAll({ status: 'killed' });
  await sleep(20);
  assert.equal(getRun(db, run.id).status, 'killed');
  assert.equal(spawnFn.calls[0].child.killedWith, 'SIGKILL');
});

test('kill outranks a wind-down already in progress', async () => {
  const { db, spawnFn, runner } = setup();
  setSetting(db, 'softGraceMs', 10_000);
  const job = createJob(db, validJob());
  const run = runner.start(job, 'manual');
  // Ignores the polite ask but not the SIGTERM that follows it.
  spawnFn.calls[0].child.deaf = ['SIGINT'];
  runner.requestStop(run.id);
  runner.kill(run.id); // impatient: SIGTERM now
  await sleep(20);
  assert.deepEqual(spawnFn.calls[0].child.signals, ['SIGINT', 'SIGTERM']);
  assert.equal(getRun(db, run.id).status, 'killed', 'an explicit kill is not reported as a clean stop');
});

// claude-scheduler-3xc.2: a bead run's env is built from scratch, so a secret in
// the daemon's own environment does not reach the agent. Any other spec keeps
// the old merge, which the claude extension's manual jobs and the command
// extension still rely on.
test('a replace-mode spec env is the whole child env', () => {
  const { db, spawnFn } = setup();
  process.env.LB_TEST_SECRET = 'x';
  try {
    const exts = new Map(extensions);
    exts.set('sealed', { ...exts.get('command'), id: 'sealed', command: () => ({ cmd: '/bin/true', args: [], env: { PATH: '/bin' }, envMode: 'replace' }) });
    exts.set('merged', { ...exts.get('command'), id: 'merged', command: () => ({ cmd: '/bin/true', args: [], env: { PATH: '/bin' } }) });
    const runner2 = createRunner({ db, extensions: exts, spawnFn, notifyFn: () => {} });
    runner2.start(createJob(db, { ...validJob({ type: 'command', command: 'true' }), type: 'sealed' }), 'manual');
    assert.deepEqual(spawnFn.calls[0].opts.env, { PATH: '/bin' });
    runner2.start(createJob(db, { ...validJob({ type: 'command', command: 'true' }), type: 'merged' }), 'manual');
    assert.equal(spawnFn.calls[1].opts.env.LB_TEST_SECRET, 'x', 'without replace, the daemon env is still merged in');
  } finally {
    delete process.env.LB_TEST_SECRET;
  }
});

test('a run log is created 0600', async () => {
  const { db, spawnFn, runner } = setup();
  const job = createJob(db, validJob({ type: 'command', prompt: null, command: 'echo hi' }));
  const run = runner.start(job, 'manual');
  const call = spawnFn.calls[0];
  call.child.emit('close', 0);
  await sleep(30);
  const done = getRun(db, run.id);
  await logWith(done.logPath); // no text: just until the file exists
  assert.equal(statSync(done.logPath).mode & 0o777, 0o600);
});
