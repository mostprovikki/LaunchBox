// Task 8 phase 1: the merge-triage switch (off / shadow), the rules settings and
// the vote history. Order is validate -> refusals the server decides alone ->
// approve() -> write, so a refused or denied request writes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { execFileSync, execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { tmpData, extensions, fakeSpawn } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import {
  openDb, createProject, createJob, getTriageSettings, setTriageMode, setTriageSettings,
  claimTriage, updateTriage,
} from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createBranches } from '../lib/branches.js';
import { createApp } from '../server.js';

let currentToken = null;

function fakeApprover({ answer = { ok: true }, degraded = false } = {}) {
  const asked = [];
  return {
    asked,
    available: () => ({ ok: true, degraded, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return typeof answer === 'function' ? answer(spec) : answer; },
    events: new EventEmitter(),
  };
}

async function boot({ answer = { ok: true }, degraded = false, noApprover = false, branches } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const approval = noApprover ? null : fakeApprover({ answer, degraded });
  const runner = createRunner({ db, extensions, spawnFn: fakeSpawn(), notifyFn: () => {} });
  const scheduler = createScheduler({ db, runner });
  currentToken = ensureToken();
  const projects = {
    refreshHealth: async () => ({ ok: true, busy: false }),
    readDeclaration: async () => null,
    adoptDeclaration: () => ({ project: null, runHooks: { sha256: '0'.repeat(64) } }),
    pollSec: () => 60, explain: () => [], warningsFor: () => [], busyStreakFor: () => 0,
    readyFor: () => ({ count: null, at: null }),
    start: () => {}, stop: () => {},
  };
  const app = createApp({
    db, runner, scheduler, extensions, awake: null, approval, token: currentToken,
    projects, beads: { version: async () => ({ version: '1.1.0' }), resetVersion: () => {} },
    branches, uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  return { db, server, approval, base: () => `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, body = {}, { token = currentToken } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: method === 'GET' ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

const mk = (db, name = 'alpha', path = `/repo/${name}`) => createProject(db, { name, path, beadsDir: `${path}/.beads`, state: 'active', config: {} });
const tP = (id) => `/api/v2/projects/${id}/triage`;
const sP = (id) => `/api/v2/projects/${id}/triage/settings`;
const hP = (id, q = '') => `/api/v2/projects/${id}/triage/history${q}`;

test('the triage routes need the token', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  const nt = { token: null };
  assert.equal((await call(base(), 'GET', tP(p.id), {}, nt)).status, 401);
  assert.equal((await call(base(), 'PUT', tP(p.id), { mode: 'shadow' }, nt)).status, 401);
  assert.equal((await call(base(), 'PUT', sP(p.id), { maxFiles: 5 }, nt)).status, 401);
  assert.equal((await call(base(), 'GET', hP(p.id), {}, nt)).status, 401);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
  assert.equal(getTriageSettings(db, p.id).maxFiles, null);
  assert.equal(approval.asked.length, 0);
});

test('turning triage on asks Touch ID without grace; a denial leaves it off', async (t) => {
  const { db, server, base, approval } = await boot({ answer: { ok: false, code: 'approval_denied' } });
  t.after(() => server.close());
  const p = mk(db);
  let r = await call(base(), 'PUT', tP(p.id), { mode: 'shadow' });
  assert.equal(r.status, 403);
  assert.equal(approval.asked[0].grace, false);
  assert.equal(approval.asked[0].detail, 'turn on merge triage (shadow: votes only) for “alpha”');
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
  approval.request = async (spec) => { approval.asked.push(spec); return { ok: true }; };
  r = await call(base(), 'PUT', tP(p.id), { mode: 'shadow' });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'shadow');
  assert.ok(r.body.onSince);
  assert.equal(approval.asked[1].grace, false);
  assert.equal(getTriageSettings(db, p.id).mode, 'shadow');
});

test('turning triage off asks nothing', async (t) => {
  const { db, server, base, approval } = await boot({ degraded: true });
  t.after(() => server.close());
  const p = mk(db);
  setTriageMode(db, p.id, 'shadow');
  const r = await call(base(), 'PUT', tP(p.id), { mode: 'off' });
  assert.equal(r.status, 200);
  assert.equal(r.body.mode, 'off');
  assert.equal(r.body.onSince, null);
  assert.equal(approval.asked.length, 0);
});

test('live is refused before any prompt: automatic merging is not built yet', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  const r = await call(base(), 'PUT', tP(p.id), { mode: 'live' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'live-not-built');
  assert.match(r.body.error, /not built yet/);
  assert.equal(approval.asked.length, 0);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
});

test('a mode that is not off, shadow or live is 400', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  for (const mode of ['on', '', null, 3, undefined, 'SHADOW']) {
    assert.equal((await call(base(), 'PUT', tP(p.id), mode === undefined ? {} : { mode })).status, 400, String(mode));
  }
  assert.equal(approval.asked.length, 0);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
});

test('with approval degraded, triage cannot be turned on and no prompt is asked', async (t) => {
  const { db, server, base, approval } = await boot({ degraded: true });
  t.after(() => server.close());
  const p = mk(db);
  let r = await call(base(), 'PUT', tP(p.id), { mode: 'shadow' });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'approval-degraded');
  r = await call(base(), 'PUT', sP(p.id), { maxFiles: 5 });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'approval-degraded');
  assert.equal(approval.asked.length, 0);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
  assert.equal(getTriageSettings(db, p.id).maxFiles, null);
});

test('with no approver wired, triage cannot be turned on', async (t) => {
  const { db, server, base } = await boot({ noApprover: true });
  t.after(() => server.close());
  const p = mk(db);
  let r = await call(base(), 'PUT', tP(p.id), { mode: 'shadow' });
  assert.equal(r.status, 503);
  assert.equal(r.body.code, 'approval_unavailable');
  r = await call(base(), 'PUT', sP(p.id), { maxFiles: 5 });
  assert.equal(r.status, 503);
  assert.equal(getTriageSettings(db, p.id).mode, 'off');
  assert.equal(getTriageSettings(db, p.id).maxFiles, null);
  // Off still works with no approver: it only narrows.
  setTriageMode(db, p.id, 'shadow');
  assert.equal((await call(base(), 'PUT', tP(p.id), { mode: 'off' })).status, 200);
});

test('an always-review pattern with unsupported characters is 400 before any prompt', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  for (const g of ['/abs/path', 'a\\b', 'a[b]', 'a{b,c}', '!a', 'a(b)', 'x]', 'x}', 'x)']) {
    const r = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['ok/**', g] });
    assert.equal(r.status, 400, g);
    assert.equal(r.body.error, 'always-review patterns support only *, ** and ?', g);
  }
  assert.equal(approval.asked.length, 0);
  assert.deepEqual(getTriageSettings(db, p.id).alwaysReview, []);
});

test('bad globs or caps are 400 before any prompt; a valid change asks Touch ID without grace', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  const bad = [
    { alwaysReview: Array.from({ length: 51 }, (_, i) => `a${i}`) },
    { alwaysReview: [''] },
    { alwaysReview: ['x'.repeat(201)] },
    { alwaysReview: ['a\0b'] },
    { alwaysReview: ['a\nb'] },
    { alwaysReview: ['a\rb'] },
    { alwaysReview: [5] },
    { alwaysReview: 'src/**' },
    { maxFiles: 0 }, { maxFiles: 201 }, { maxFiles: 1.5 }, { maxFiles: '5' },
    { maxLines: 0 }, { maxLines: 10001 }, { maxLines: 2.5 },
    { model: 'gpt' }, { model: 7 },
  ];
  for (const body of bad) {
    assert.equal((await call(base(), 'PUT', sP(p.id), body)).status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal(approval.asked.length, 0);
  assert.deepEqual(getTriageSettings(db, p.id).alwaysReview, []);
  const r = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['src/auth/**', '*.sql'], maxFiles: 20, maxLines: 500, model: 'sonnet' });
  assert.equal(r.status, 200);
  assert.equal(approval.asked.length, 1);
  assert.equal(approval.asked[0].grace, false);
  assert.equal(approval.asked[0].detail, 'change the merge triage rules for “alpha”');
  assert.deepEqual(r.body.alwaysReview, ['src/auth/**', '*.sql']);
  assert.equal(r.body.maxFiles, 20);
  assert.equal(r.body.model, 'sonnet');
  assert.equal(getTriageSettings(db, p.id).maxLines, 500);
  // A denial writes nothing.
  approval.request = async (spec) => { approval.asked.push(spec); return { ok: false, code: 'approval_denied' }; };
  assert.equal((await call(base(), 'PUT', sP(p.id), { maxFiles: 30 })).status, 403);
  assert.equal(getTriageSettings(db, p.id).maxFiles, 20);
});

test('saving always-review patterns answers how many tracked files each matches', async (t) => {
  const files = new Set(['db/a.sql', 'db/b.sql', 'lib/auth/x.js', 'lib/auth/y.js', 'lib/auth/z.js', 'README.md']);
  const { db, server, base } = await boot({ branches: { filesAt: async () => files } });
  t.after(() => server.close());
  const p = mk(db);
  const r = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['db', 'lib/auth/**', 'dbb'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.alwaysReviewMatches, [
    { pattern: 'db', count: 2 }, { pattern: 'lib/auth/**', count: 3 }, { pattern: 'dbb', count: 0 },
  ]);
  // The same answer when nothing changed, so the page can show it on a repeat save.
  const again = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['db', 'lib/auth/**', 'dbb'] });
  assert.deepEqual(again.body.alwaysReviewMatches, r.body.alwaysReviewMatches);
});

test('a repository that cannot be read leaves the match counts out, and the save still works', async (t) => {
  const { db, server, base } = await boot({ branches: { filesAt: async () => { throw new Error('no repo'); } } });
  t.after(() => server.close());
  const p = mk(db);
  const r = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['db'] });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.alwaysReview, ['db']);
  assert.equal(r.body.alwaysReviewMatches, null);
});

test('an unchanged mode or unchanged settings answer 200 with no prompt', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  assert.equal((await call(base(), 'PUT', tP(p.id), { mode: 'off' })).status, 200);
  setTriageMode(db, p.id, 'shadow');
  setTriageSettings(db, p.id, { alwaysReview: ['a/**'], maxFiles: 9, model: 'haiku' });
  assert.equal((await call(base(), 'PUT', tP(p.id), { mode: 'shadow' })).status, 200);
  const r = await call(base(), 'PUT', sP(p.id), { alwaysReview: ['a/**'], maxFiles: 9, model: 'haiku' });
  assert.equal(r.status, 200);
  assert.equal(r.body.maxFiles, 9);
  assert.equal(approval.asked.length, 0);
  assert.equal((await call(base(), 'PUT', tP('nope'), { mode: 'off' })).status, 404);
  assert.equal((await call(base(), 'GET', tP('nope'))).status, 404);
  assert.equal((await call(base(), 'PUT', sP('nope'), { maxFiles: 3 })).status, 404);
  assert.equal((await call(base(), 'GET', hP('nope'))).status, 404);
});

test('PUT /api/projects/:id cannot change triage', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  const before = getTriageSettings(db, p.id);
  await call(base(), 'PUT', `/api/projects/${p.id}`, { mode: 'shadow', alwaysReview: ['x'], maxFiles: 3, model: 'opus' });
  assert.deepEqual(getTriageSettings(db, p.id), before);
});

test('the triage status reports the shadow count and never allows live in phase 1', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  setTriageMode(db, p.id, 'shadow');
  for (let i = 0; i < 10; i++) {
    const row = claimTriage(db, { projectId: p.id, branch: `scheduler/x--b${i}`, beadId: `b${i}`, tipSha: `${i}`.repeat(40), mode: 'shadow' });
    updateTriage(db, row.id, { state: 'done', vote: 'merge', voteSource: 'reviewer', outcome: 'waiting' });
  }
  const r = await call(base(), 'GET', tP(p.id));
  assert.equal(r.status, 200);
  assert.deepEqual(Object.keys(r.body).sort(), ['alwaysReview', 'defaults', 'liveAllowed', 'maxFiles', 'maxLines', 'mode', 'model', 'onSince', 'projectId', 'shadowNeeded', 'shadowResults'].sort());
  assert.equal(r.body.shadowResults, 10);
  assert.equal(r.body.shadowNeeded, 10);
  assert.equal(r.body.liveAllowed, false);
  assert.deepEqual(r.body.defaults, { maxFiles: 15, maxLines: 300 });
  console.log('GET triage body:', JSON.stringify(r.body));
});

test('history lists votes newest first with what the owner did', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lb-triage-hist-'));
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Jane Doe', '-c', 'user.email=jane@example.com', ...a], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'init');
  g('checkout', '-q', '-b', 'scheduler/one--bd-1'); writeFileSync(join(repo, 'b.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'one');
  const tipMerged = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main'); g('merge', '-q', '--ff-only', 'scheduler/one--bd-1');
  g('checkout', '-q', '-b', 'scheduler/three--bd-3'); writeFileSync(join(repo, 'c.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'three');
  const tipWaiting = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  const tipGone = 'f'.repeat(40);

  const { db, server, base } = await boot({ branches: createBranches() });
  t.after(() => { server.close(); rmSync(repo, { recursive: true, force: true }); });
  const p = mk(db, 'alpha', repo);
  const add = (branch, beadId, tipSha, extra, at) => {
    const row = claimTriage(db, { projectId: p.id, branch, beadId, tipSha, mode: 'shadow' });
    updateTriage(db, row.id, { state: 'done', vote: 'merge', voteSource: 'reviewer', outcome: 'waiting', reasons: ['looks fine'], rules: [{ n: 1, ok: true }], ...extra });
    db.prepare('UPDATE triage SET createdAt = ? WHERE id = ?').run(at, row.id);
  };
  add('scheduler/one--bd-1', 'bd-1', tipMerged, {}, '2026-12-01T00:00:00.000Z');
  add('scheduler/two--bd-2', 'bd-2', tipGone, {}, '2026-12-02T00:00:00.000Z');
  add('scheduler/three--bd-3', 'bd-3', tipWaiting, {}, '2026-12-03T00:00:00.000Z');
  add('scheduler/four--bd-4', 'bd-4', tipMerged, { outcome: 'auto-merged' }, '2026-12-04T00:00:00.000Z');
  createJob(db, {
    name: 'alpha: Add widget', type: 'claude', enabled: false, cwd: tmpdir(),
    params: { prompt: 'work', permMode: 'acceptEdits', _beadId: 'bd-3', _projectId: p.id, _beadTitle: 'Add widget' },
    schedule: { type: 'once', at: '2026-01-01T00:00:00.000Z' },
  });

  const r = await call(base(), 'GET', hP(p.id));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.rows.map((x) => x.beadId), ['bd-4', 'bd-3', 'bd-2', 'bd-1']);
  assert.deepEqual(r.body.rows.map((x) => x.ownerAction), ['auto-merged', 'waiting', 'discarded', 'merged']);
  assert.equal(r.body.rows[1].title, 'Add widget');
  assert.equal(r.body.rows[2].title, null);
  assert.deepEqual(r.body.rows[1].reasons, ['looks fine']);
  assert.equal(r.body.rows[1].mode, 'shadow');
  assert.equal(r.body.rows[1].branch, 'scheduler/three--bd-3');
  assert.equal(r.body.rows[1].tipSha, tipWaiting);
  assert.ok(r.body.rows[1].createdAt);
  assert.equal((await call(base(), 'GET', hP(p.id, '?limit=2'))).body.rows.length, 2);
  assert.equal((await call(base(), 'GET', hP(p.id, '?limit=0'))).body.rows.length, 1);
  assert.equal((await call(base(), 'GET', hP(p.id, '?limit=zzz'))).body.rows.length, 4);
  console.log('GET history body:', JSON.stringify({ rows: [r.body.rows[1]] }));
});

test('history asks git once for every row, not once per row', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lb-triage-hist-n-'));
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Jane Doe', '-c', 'user.email=jane@example.com', ...a], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'init');
  const tipMerged = g('rev-parse', 'HEAD');
  const calls = [];
  const counting = (cmd, args, opts, cb) => { calls.push(args.join(' ')); return execFile(cmd, args, opts, cb); };
  const { db, server, base } = await boot({ branches: createBranches({ execFileFn: counting }) });
  t.after(() => { server.close(); rmSync(repo, { recursive: true, force: true }); });
  const p = mk(db, 'alpha', repo);
  for (let i = 1; i <= 10; i++) {
    const row = claimTriage(db, { projectId: p.id, branch: `scheduler/n${i}--bd-${i}`, beadId: `bd-${i}`, tipSha: tipMerged, mode: 'shadow' });
    updateTriage(db, row.id, { state: 'done', vote: 'merge', voteSource: 'reviewer', outcome: 'waiting', reasons: [], rules: [] });
  }
  calls.length = 0;
  const r = await call(base(), 'GET', hP(p.id));
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.rows.map((x) => x.ownerAction), Array(10).fill('merged'));
  assert.equal(calls.filter((c) => c.includes('merge-base')).length, 0, calls.join('\n'));
  assert.ok(calls.length <= 4, `git calls for 10 rows: ${calls.length}`);
});

test('history asks git a fixed number of times for rows that are not merged, live or gone', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'lb-triage-hist-live-'));
  const g = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=Jane Doe', '-c', 'user.email=jane@example.com', ...a], { encoding: 'utf8' }).trim();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), '1\n'); g('add', '.'); g('commit', '-q', '-m', 'init');
  const tipMerged = g('rev-parse', 'HEAD');
  g('checkout', '-q', '-b', 'side');
  writeFileSync(join(repo, 'b.txt'), '2\n'); g('add', '.'); g('commit', '-q', '-m', 'work');
  const tipOpen = g('rev-parse', 'HEAD');
  g('checkout', '-q', 'main');
  for (let i = 1; i <= 6; i++) g('branch', `scheduler/live${i}--bd-${i}`, tipOpen);
  const calls = [];
  const counting = (cmd, args, opts, cb) => { calls.push(args.join(' ')); return execFile(cmd, args, opts, cb); };
  const { db, server, base } = await boot({ branches: createBranches({ execFileFn: counting }) });
  t.after(() => { server.close(); rmSync(repo, { recursive: true, force: true }); });
  const p = mk(db, 'alpha', repo);
  const want = [];
  const add = (branch, tipSha, n, action) => {
    const row = claimTriage(db, { projectId: p.id, branch, beadId: `bd-${n}`, tipSha, mode: 'shadow' });
    updateTriage(db, row.id, { state: 'done', vote: 'merge', voteSource: 'reviewer', outcome: 'waiting', reasons: [], rules: [] });
    want.push([branch, action]);
  };
  for (let i = 1; i <= 6; i++) add(`scheduler/live${i}--bd-${i}`, tipOpen, i, 'waiting');
  for (let i = 7; i <= 12; i++) add(`scheduler/gone${i}--bd-${i}`, tipOpen, i, 'discarded');
  add('scheduler/done13--bd-13', tipMerged, 13, 'merged');
  await call(base(), 'GET', hP(p.id)); // the default branch is looked up once per repo and cached; count a warm request
  calls.length = 0;
  const r = await call(base(), 'GET', hP(p.id));
  assert.equal(r.status, 200);
  const byBranch = new Map(r.body.rows.map((x) => [x.branch, x.ownerAction]));
  assert.equal(byBranch.size, want.length);
  for (const [b, a] of want) assert.equal(byBranch.get(b), a, b);
  assert.ok(calls.length <= 4, `git calls for ${want.length} rows: ${calls.length}\n${calls.join('\n')}`);
});
