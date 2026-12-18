// Task 5 (frontdesk changes): project hold, unhold and the phone-unhold switch.
// Order is validate -> authorize -> write: refusals the server can decide itself
// come before any prompt, and leave the row as it was. A fakeApprover throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { tmpData, extensions, fakeSpawn } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb, createProject, getProject, setProjectHold, setPhoneMayUnhold } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

let currentToken = null;

function fakeApprover({ answer = { ok: true } } = {}) {
  const asked = [];
  return {
    asked,
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return typeof answer === 'function' ? answer(spec) : answer; },
    events: new EventEmitter(),
  };
}

async function boot(answer = { ok: true }) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const approval = fakeApprover({ answer });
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
    uninstallFn: () => {},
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

const mk = (db, name = 'alpha') => createProject(db, { name, path: `/repo/${name}`, beadsDir: `/repo/${name}/.beads`, state: 'active', config: {} });
const holdP = (id) => `/api/v2/projects/${id}/hold`;
const switchP = (id) => `/api/v2/projects/${id}/phone-unhold`;

test('the hold routes need the token', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  assert.equal((await call(base(), 'POST', holdP(p.id), {}, { token: null })).status, 401);
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  assert.equal((await call(base(), 'DELETE', holdP(p.id), {}, { token: null })).status, 401);
  assert.equal((await call(base(), 'PUT', switchP(p.id), { allowed: true }, { token: null })).status, 401);
  assert.equal(getProject(db, p.id).heldAt, '2026-01-01T00:00:00.000Z');
  assert.equal(getProject(db, p.id).phoneMayUnhold, false);
  assert.equal(approval.asked.length, 0);
});

test('hold on an unknown project is 404', async (t) => {
  const { server, base } = await boot();
  t.after(() => server.close());
  // The error body tells a missing project from a missing route.
  for (const r of [
    await call(base(), 'POST', holdP('nope')),
    await call(base(), 'DELETE', holdP('nope')),
    await call(base(), 'PUT', switchP('nope'), { allowed: false }),
  ]) {
    assert.equal(r.status, 404);
    assert.deepEqual(r.body, { error: 'not found' });
  }
});

test('hold sets heldAt once; a second hold keeps the first time', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  const a = await call(base(), 'POST', holdP(p.id));
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(a.body.ok, true);
  assert.equal(a.body.projectId, p.id);
  assert.equal(a.body.phoneMayUnhold, false);
  assert.ok(a.body.heldAt);
  await new Promise((r) => setTimeout(r, 5));
  const b = await call(base(), 'POST', holdP(p.id));
  assert.equal(b.body.heldAt, a.body.heldAt);
  assert.equal(getProject(db, p.id).heldAt, a.body.heldAt);
});

test('GET /api/projects shows heldAt and phoneMayUnhold', async (t) => {
  const { db, server, base } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  setPhoneMayUnhold(db, p.id, true);
  const r = await call(base(), 'GET', '/api/projects', undefined);
  const row = (r.body.projects ?? r.body).find((x) => x.id === p.id);
  assert.equal(row.heldAt, '2026-01-01T00:00:00.000Z');
  assert.equal(row.phoneMayUnhold, true);
});

test('with the switch off, a token-only unhold is refused 403 and no prompt is asked', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  const r = await call(base(), 'DELETE', holdP(p.id));
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'unhold-needs-mac');
  assert.equal(approval.asked.length, 0);
  assert.equal(getProject(db, p.id).heldAt, '2026-01-01T00:00:00.000Z');
});

test('with the switch off, an unhold atMac asks Touch ID without grace; a denial keeps the hold', async (t) => {
  const { db, server, base, approval } = await boot({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const p = mk(db);
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  const denied = await call(base(), 'DELETE', holdP(p.id), { atMac: true });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'approval_denied');
  assert.equal(approval.asked.length, 1);
  assert.equal(approval.asked[0].action, 'project.unhold');
  assert.equal(approval.asked[0].grace, false);
  assert.equal(approval.asked[0].detail, 'lift the hold on “alpha” so it can start beads again');
  assert.equal(getProject(db, p.id).heldAt, '2026-01-01T00:00:00.000Z');

  // an allowing approver lifts it, via touch-id
  const ok = await boot();
  t.after(() => ok.server.close());
  const q = mk(ok.db);
  setProjectHold(ok.db, q.id, '2026-01-01T00:00:00.000Z');
  const r = await call(ok.base(), 'DELETE', holdP(q.id), { atMac: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual({ ok: r.body.ok, projectId: r.body.projectId, heldAt: r.body.heldAt, via: r.body.via },
    { ok: true, projectId: q.id, heldAt: null, via: 'touch-id' });
  assert.equal(ok.approval.asked[0].grace, false);
  assert.equal(getProject(ok.db, q.id).heldAt, null);
});

test('with the switch on, a token-only unhold lifts the hold and asks nothing', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  setPhoneMayUnhold(db, p.id, true);
  const r = await call(base(), 'DELETE', holdP(p.id));
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.via, 'switch');
  assert.equal(r.body.heldAt, null);
  assert.equal(approval.asked.length, 0);
  assert.equal(getProject(db, p.id).heldAt, null);
  // not held: nothing to lift, no prompt
  const again = await call(base(), 'DELETE', holdP(p.id));
  assert.equal(again.status, 200);
  assert.equal(again.body.via, 'none');
  assert.equal(approval.asked.length, 0);
});

test('switching phone-unhold on asks Touch ID without grace; a denial leaves it off', async (t) => {
  const { db, server, base, approval } = await boot({ ok: false, code: 'approval_denied' });
  t.after(() => server.close());
  const p = mk(db);
  const r = await call(base(), 'PUT', switchP(p.id), { allowed: true });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'approval_denied');
  assert.equal(approval.asked.length, 1);
  assert.equal(approval.asked[0].action, 'project.phone-unhold');
  assert.equal(approval.asked[0].grace, false);
  assert.equal(approval.asked[0].detail, 'let the phone lift a hold on “alpha” without Touch ID');
  assert.equal(getProject(db, p.id).phoneMayUnhold, false);

  const ok = await boot();
  t.after(() => ok.server.close());
  const q = mk(ok.db);
  const s = await call(ok.base(), 'PUT', switchP(q.id), { allowed: true });
  assert.equal(s.status, 200, JSON.stringify(s.body));
  assert.deepEqual({ ok: s.body.ok, projectId: s.body.projectId, phoneMayUnhold: s.body.phoneMayUnhold },
    { ok: true, projectId: q.id, phoneMayUnhold: true });
  assert.equal(ok.approval.asked[0].grace, false);
  assert.equal(getProject(ok.db, q.id).phoneMayUnhold, true);
});

test('switching phone-unhold off asks nothing', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  setPhoneMayUnhold(db, p.id, true);
  const r = await call(base(), 'PUT', switchP(p.id), { allowed: false });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.phoneMayUnhold, false);
  assert.equal(approval.asked.length, 0);
  assert.equal(getProject(db, p.id).phoneMayUnhold, false);
  // unchanged value: 200, still no prompt
  const same = await call(base(), 'PUT', switchP(p.id), { allowed: false });
  assert.equal(same.status, 200);
  assert.equal(approval.asked.length, 0);
});

test('a phone-unhold body without a boolean is 400 before any prompt', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = mk(db);
  for (const body of [{}, { allowed: 'true' }, { allowed: 1 }, { allowed: null }]) {
    const r = await call(base(), 'PUT', switchP(p.id), body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
  assert.equal(approval.asked.length, 0);
  assert.equal(getProject(db, p.id).phoneMayUnhold, false);
});

test('activating a held project still asks Touch ID and keeps the hold', async (t) => {
  const { db, server, base, approval } = await boot();
  t.after(() => server.close());
  const p = createProject(db, { name: 'beta', path: '/repo/beta', beadsDir: '/repo/beta/.beads', state: 'paused', config: {} });
  setProjectHold(db, p.id, '2026-01-01T00:00:00.000Z');
  const r = await call(base(), 'PUT', `/api/projects/${p.id}`, { state: 'active' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(approval.asked.length, 1);
  assert.equal(approval.asked[0].action, 'project.activate');
  assert.equal(getProject(db, p.id).state, 'active');
  assert.equal(getProject(db, p.id).heldAt, '2026-01-01T00:00:00.000Z');
});
