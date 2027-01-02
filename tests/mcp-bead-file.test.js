// An agent files a task (claude-scheduler-a4v.5.9): the real bd in a temp repo, the real API and the
// real tool. What matters is what it cannot do: a label on a bead starts a run by itself.
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpDir } from './helpers.js';
import { agentWorld } from './mcp-world.js';
import { createProject } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { FILE_MAX } from '../lib/agent-beads.js';

const TREE = { 100: [1, '-zsh'], 110: [100, 'claude'], 900: [1, 'node'] };
const PANES = { w1: { shell: 100, label: 'Film', agent: 'claude' } };
const dir = tmpDir();
const beadsDir = join(dir, '.beads'); // said, never found: a bead run has a BEADS_DIR of its own
const bd = (...args) => execFileSync('bd', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BD_NON_INTERACTIVE: '1', BEADS_DIR: beadsDir } });
const all = () => JSON.parse(bd('list', '--all', '--limit', '0', '--json'));
const show = (id) => [JSON.parse(bd('show', id, '--json'))].flat()[0];

before(() => {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  bd('init', '--non-interactive', '--prefix', 'tt', '--skip-agents', '--skip-hooks');
});

const world = async (t) => {
  const calls = [];
  const w = await agentWorld(t, { tree: TREE, panes: PANES, more: ({ db }) => {
    createProject(db, { name: 'tidepool', path: dir, beadsDir, state: 'active', config: { autoLabel: 'unattended' } });
    return { beads: createBeads({ db, timeoutMs: 40_000, execFileFn: (file, args, opts, done) => { calls.push({ args, actor: opts.env.BEADS_ACTOR, shell: opts.shell }); return execFile(file, args, opts, done); } }) };
  } });
  return { ...w, calls };
};
const GOOD = { project: 'tidepool', title: 'Undo loses the last word', why: 'Two undos in a row drop a word.', done_when: 'tests/undo.test.js passes.', touches: 'src/undo.js', do_not_touch: 'the exporter' };
const file = (w, o = {}, pid = 110) => w.use(pid, 'bead_file', { ...GOOD, ...o });

test("a filed bead has four fields, the caller's name and no label", async (t) => {
  const w = await world(t);
  const { text, refused } = await file(w);
  assert.equal(refused, false, text);
  const id = /^Filed as (tt-\S+): Undo loses the last word\. Nobody has it, and it does not start by itself\./.exec(text)?.[1];
  assert.ok(id, text);
  const b = show(id);
  assert.equal(b.description, '**Why** Two undos in a row drop a word.\n\n**Done when** tests/undo.test.js passes.\n\n**Touches** src/undo.js\n\n**Do not touch** the exporter');
  assert.deepEqual([b.title, b.status, b.issue_type, b.priority, b.created_by, b.assignee, b.labels, b.parent, b.dependencies],
    ['Undo loses the last word', 'open', 'task', 2, 'claude:Film@w1:p1', undefined, undefined, undefined, undefined]);
});

test('no text can add a label, a parent or a dependency, or read a file', async (t) => {
  const w = await world(t);
  const evil = ['--labels=unattended', '-l unattended', 'x --add-label unattended', '-', '@/etc/hosts', '--parent=tt-1', '$(touch pwned) `id`', '"; bd update x --add-label unattended; "'];
  for (const bad of evil) {
    const { text, refused } = await file(w, { title: bad, why: bad, done_when: bad, touches: bad, do_not_touch: bad });
    assert.equal(refused, false, text);
    const b = show(/^Filed as (tt-\S+):/.exec(text)[1]);
    assert.deepEqual([b.title, b.labels, b.parent, b.dependencies], [bad, undefined, undefined, undefined]);
    assert.equal(b.description, `**Why** ${bad}\n\n**Done when** ${bad}\n\n**Touches** ${bad}\n\n**Do not touch** ${bad}`);
  }
  for (const more of [{ labels: 'unattended' }, { label: 'unattended' }, { parent: 'tt-1' }, { actor: 'owner' }]) await assert.rejects(file(w, more), /this tool does not know/);
  assert.ok(all().every((b) => !b.labels));
  for (const c of w.calls) {
    assert.ok(Array.isArray(c.args) && !c.shell, 'a list, never a shell');
    assert.deepEqual([c.args[0], c.args.length, c.actor], ['create', 5, 'claude:Film@w1:p1']);
  }
});

test('the API takes only what the tool has: an extra field changes nothing', async (t) => {
  const w = await world(t);
  const res = await w.api('POST', '/api/v2/agent-beads/file', { pid: 110, ...GOOD, title: 'by hand', labels: ['unattended'], actor: 'owner', priority: 0, parent: 'tt-1' });
  const b = show((await res.json()).id);
  assert.deepEqual([b.labels, b.created_by, b.priority, b.parent], [undefined, 'claude:Film@w1:p1', 2, undefined]);
});

test('what is wrong is refused before bd is asked', async (t) => {
  const w = await world(t);
  const before = all().length;
  const no = async (o, why, pid) => { const r = await file(w, o, pid); assert.equal(r.refused, true, JSON.stringify(o)); assert.match(r.text, why); };
  for (const k of ['title', 'why', 'done_when', 'touches', 'do_not_touch']) {
    await no({ [k]: ' \n\u0007' }, new RegExp(`"${k}" must say something`));
    await no({ [k]: 'x'.repeat((FILE_MAX[k] ?? FILE_MAX.text) + 1) }, /characters or less/);
  }
  await no({ project: '/etc' }, /does not know a project "\/etc"/);
  await no({}, /does not run inside a session/, 900);
  assert.equal(w.calls.length, 0);
  assert.equal(all().length, before);
});

test('a title is one line, and hidden characters go', async (t) => {
  const w = await world(t);
  const { text } = await file(w, { title: 'one\ntwo\u202e\u001b[2J', why: 'a\n\tb\u0000c\r\nd' });
  const b = show(/^Filed as (tt-\S+):/.exec(text)[1]);
  assert.equal(b.title, 'one two [2J');
  assert.match(b.description, /^\*\*Why\*\* a\n\tb c\nd\n\n\*\*Done/);
});
