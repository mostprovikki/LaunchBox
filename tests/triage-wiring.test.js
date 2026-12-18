// Phase 1 wiring: a settled bead reaches the triage engine, and the engine's
// events are logged. main() itself is never run here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { wireTriage } from '../server.js';

test('a settled closed bead reaches the triage engine', () => {
  const projects = { events: new EventEmitter() };
  const calls = [];
  const triage = { events: new EventEmitter(), onSettled: (e) => calls.push(e) };
  const log = { log: () => {}, error: () => {} };
  wireTriage({ projects, triage, log });
  const e = { projectId: 'p1', beadId: 'x-1', runId: 'r1', outcome: 'closed' };
  projects.events.emit('settled', e);
  assert.deepEqual(calls, [e]);
});

test('triage events are logged', () => {
  const projects = { events: new EventEmitter() };
  const triage = { events: new EventEmitter(), onSettled: () => {} };
  const lines = [];
  const log = { log: (m) => lines.push(['log', m]), error: (m) => lines.push(['error', m]) };
  wireTriage({ projects, triage, log });
  triage.events.emit('voted', { projectId: 'p1', branch: 'scheduler/a--x-1', vote: 'quick', outcome: 'shadow' });
  triage.events.emit('deferred', { projectId: 'p1', branch: 'scheduler/a--x-1', why: 'busy' });
  triage.events.emit('error', { projectId: 'p1', branch: null, message: 'boom' });
  assert.deepEqual(lines, [
    ['log', 'triage: scheduler/a--x-1 voted quick → shadow'],
    ['log', 'triage: scheduler/a--x-1 waits (busy)'],
    ['error', 'triage: p1 — boom'],
  ]);
});
