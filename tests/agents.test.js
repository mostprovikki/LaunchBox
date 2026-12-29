import test from 'node:test';
import assert from 'node:assert/strict';
import { extensions } from './helpers.js';
import { createAgents, DEFAULT_AGENT } from '../lib/agents.js';
import { parseProjectConfig, pinDeclaration } from '../lib/projects.js';

const agents = createAgents(extensions);

test('Claude is the only agent, and a project that names none gets it', () => {
  assert.deepEqual(agents.list().map((a) => a.id), ['claude']);
  assert.equal(DEFAULT_AGENT, 'claude');
  for (const config of [undefined, null, {}, { autoLabel: 'x' }]) {
    assert.equal(agents.forRun(config, 'bead').agent.id, 'claude');
    assert.equal(agents.forRun(config, 'review').agent.id, 'claude');
  }
  assert.deepEqual(agents.main().program, { key: 'claudePath', fallback: 'claude' });
});

test('a job type that is not an agent, or not one for this kind of run, is refused in words', () => {
  assert.match(agents.forRun({ agent: 'command' }, 'bead').problem, /"command", which LaunchBox does not have/);
  assert.match(agents.forRun({ agent: 'gone' }, 'bead').problem, /"gone"/);
  const half = createAgents(new Map([['x', { id: 'x', agent: { runs: ['review'], lock: 'own' } }], ['y', { id: 'y', agent: { runs: ['review'] } }]]));
  assert.match(half.forRun({ agent: 'x' }, 'bead').problem, /does not take beads/);
  assert.equal(half.forRun({ agent: 'x' }, 'review').problem, null);
  assert.match(half.forRun({ agent: 'y' }, 'review').problem, /nothing would hold "y" on unattended reviews/);
});

test('.scheduler.json may name the agent; a value that is not a name is an error', () => {
  assert.equal(parseProjectConfig({ autoLabel: 'a' }).config.agent, 'claude');
  assert.equal(parseProjectConfig({ autoLabel: 'a', agent: 'other-one' }).config.agent, 'other-one');
  for (const agent of ['', 'Two Words', '../x', 7, null, ['claude'], 'a'.repeat(33)]) {
    const r = parseProjectConfig({ autoLabel: 'a', agent });
    assert.equal(r.ok, false, JSON.stringify(agent));
    assert.match(r.errors.join(' '), /agent must be/);
  }
});

test('an active project keeps the agent its owner approved, and one stored before agents existed is Claude', () => {
  const active = { state: 'active' };
  const stored = { autoLabel: 'a', defaults: { permMode: 'default' } };
  const same = pinDeclaration(active, stored, { ...stored, agent: 'claude' });
  assert.equal(same.refused, false);
  const other = pinDeclaration(active, stored, { ...stored, agent: 'other' });
  assert.deepEqual([other.refused, other.fields, other.config.agent], [true, ['agent'], 'claude']);
  assert.equal(pinDeclaration({ state: 'pending' }, stored, { ...stored, agent: 'other' }).config.agent, 'other');
});
