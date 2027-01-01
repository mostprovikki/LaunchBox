// Taking a task under your own name (claude-scheduler-a4v.5.3): the real bd in a temp repo, the real
// API and the real tools. Only `ps` and herdr are made up: three agents in three tabs, and two of the
// tabs have the same label, as on the owner's Mac.
import test, { after, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpData, tmpDir, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb, createProject } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createMacLoad } from '../lib/mac-load.js';
import { createApp } from '../server.js';
import { callLaunchBox, createServer, loadTools } from '../mcp/server.mjs';

const TABS = { w1: '2', w2: '2', w3: 'Film cut; rm' };
const TREE = { 100: [1, '-zsh'], 101: [100, 'claude'], 200: [1, '-zsh'], 201: [200, 'claude'], 300: [1, '-zsh'], 301: [300, 'agy'], 900: [1, 'node'] };
const ONE = 101; const TWO = 201; const AGY = 301; const NOBODY = 900;
const SHELL = { w1: 100, w2: 200, w3: 300 };

const dir = tmpDir();
// Said, never found: this suite also runs inside a bead run, whose BEADS_DIR is a real task list.
const beadsDir = join(dir, '.beads');
const bd = (args, actor = 'owner') => execFileSync('bd', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, BD_NON_INTERACTIVE: '1', BEADS_ACTOR: actor, BEADS_DIR: beadsDir } });
const show = (id) => [JSON.parse(bd(['show', id, '--json']))].flat()[0];
const add = (title, ...more) => [JSON.parse(bd(['create', `--title=${title}`, '--type=task', ...more, '--json']))].flat()[0].id;
const calls = []; // what LaunchBox gave to bd
let server; let tools; let db; let project; let id;
const box = { port: process.env.LB_PORT, data: null };

before(async () => {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  bd(['init', '--non-interactive', '--prefix', 'tt', '--skip-agents', '--skip-hooks']);
  const data = tmpData();
  ensureDirs();
  db = openDb(join(data, 'test.db'));
  const exec = async (file, args) => {
    if (file === '/bin/ps') return Object.entries(TREE).map(([pid, [ppid, cmd]]) => `${pid} ${ppid} 0:01.00 1000 ${cmd}`).join('\n');
    return JSON.stringify({ result: {
      'pane list': { panes: Object.keys(TABS).map((w) => ({ pane_id: `${w}:p1`, terminal_id: w, tab_id: w, agent: 'claude' })) },
      'tab list': { tabs: Object.entries(TABS).map(([tab_id, label]) => ({ tab_id, label })) },
      'pane process-info': { process_info: { shell_pid: SHELL[args[3]?.split(':')[0]] } },
    }[args.slice(0, 2).join(' ')] });
  };
  const mac = createMacLoad({ db, exec, claudeSessions: () => [], cores: 10, load: () => 1, clock: () => ({ busy: 0, all: 0 }) });
  const { execFile } = await import('node:child_process');
  const beads = createBeads({ db, timeoutMs: 40_000, execFileFn: (file, args, opts, done) => { calls.push({ args, actor: opts.env.BEADS_ACTOR, shell: opts.shell }); return execFile(file, args, opts, done); } });
  project = createProject(db, { name: 'tidepool', path: dir, beadsDir, state: 'active', config: { autoLabel: 'unattended' } });
  const spawnFn = () => { throw new Error('no run should start in this suite'); };
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: () => null });
  const scheduler = createScheduler({ db, runner, pause: null });
  server = createApp({ db, runner, scheduler, extensions, awake: createAwake({ db, runner, scheduler, pause: null, spawnFn }), token: ensureToken(), mac, beads }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  process.env.LB_PORT = String(server.address().port);
  tools = await loadTools(join(import.meta.dirname, '..', 'mcp', 'tools'), (line) => { throw new Error(line); });
});
after(() => { server.close(); if (box.port === undefined) delete process.env.LB_PORT; else process.env.LB_PORT = box.port; });
beforeEach(() => { id = add('Undo works'); calls.length = 0; });

/** An agent calls a tool. -> { text, refused } */
async function use(pid, name, args = {}) {
  const out = [];
  const s = createServer({ tools, ctx: { call: callLaunchBox, caller: { pid } }, write: (line) => out.push(JSON.parse(line)), log: (line) => { throw new Error(line); } });
  await s.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
  assert.equal(out[0].error, undefined, JSON.stringify(out[0].error));
  return { text: out[0].result.content[0].text, refused: out[0].result.isError === true };
}
const claim = (pid, bead = id) => use(pid, 'bead_claim', { project: 'tidepool', bead });
const release = (pid, bead = id) => use(pid, 'bead_release', { project: 'tidepool', bead });

test('two sessions claim one bead at the same moment and one is refused', async () => {
  const answers = await Promise.all([claim(ONE), claim(TWO)]); // their tabs have the same label
  assert.equal(answers.filter((a) => a.refused).length, 1, JSON.stringify(answers));
  const holder = show(id).assignee;
  assert.ok(['claude:2@w1:p1', 'claude:2@w2:p1'].includes(holder), holder);
  assert.equal(answers.findIndex((a) => !a.refused), holder.includes('w1') ? 0 : 1, 'the one who was told yes holds it');
  assert.ok(answers.find((a) => a.refused).text.includes(`is taken by ${holder}`), 'the other is told who has it');
  assert.equal(show(id).status, 'in_progress');
});

test('the same caller may claim again, also after the owner renamed the tab', async () => {
  assert.match((await claim(ONE)).text, /^You have tt-\S+ now: Undo works/);
  assert.equal((await claim(ONE)).refused, false);
  TABS.w1 = 'Editor';
  try {
    const again = await claim(ONE);
    assert.equal(again.refused, false, again.text);
    assert.equal((await release(ONE)).refused, false);
  } finally { TABS.w1 = '2'; }
  assert.equal(show(id).status, 'open');
});

test('only the holder can release', async () => {
  assert.match((await release(ONE)).text, /is not taken/);
  await claim(ONE);
  for (const other of [TWO, AGY]) {
    const no = await release(other);
    assert.equal(no.refused, true);
    assert.match(no.text, /is held by claude:2@w1:p1/);
  }
  assert.equal(show(id).assignee, 'claude:2@w1:p1');
  const yes = await release(ONE);
  assert.match(yes.text, /is free again/);
  assert.doesNotMatch(yes.text, /by itself/);
  const row = show(id);
  assert.deepEqual([row.status, row.assignee ?? ''], ['open', '']);
});

test('what LaunchBox runs, or the owner took, is not given away or released', async () => {
  for (const [holder, says] of [['launchbox', /LaunchBox runs it now/], ['Robin', /is taken by Robin/]]) {
    const other = add('Another');
    bd(['update', other, '--claim'], holder);
    const no = await claim(ONE, other);
    assert.equal(no.refused, true);
    assert.match(no.text, says);
    assert.equal((await release(ONE, other)).refused, true);
    assert.equal(show(other).assignee, holder);
  }
});

test('a claim made by hand in the same tab is the same holder, as the skill says to do it', async () => {
  const skill = readFileSync(join(import.meta.dirname, '..', 'skills', 'registered-repo-session', 'SKILL.md'), 'utf8');
  assert.ok(skill.includes('BEADS_ACTOR="claude@$HERDR_PANE_ID" bd update <id> --claim'));
  bd(['update', id, '--claim'], 'claude@w1:p1');
  assert.equal((await claim(TWO)).refused, true);
  assert.equal((await claim(ONE)).refused, false);
  assert.equal((await release(ONE)).refused, false);
  bd(['update', id, '--claim'], 'agy@w1:p1');
  assert.match((await claim(ONE)).text, /is taken by agy@w1:p1/, 'another agent, in the tab it had');
});

test('a name cannot carry anything into the command, and no label is ever added', async () => {
  await claim(AGY);
  assert.equal(show(id).assignee, 'agy:Film-cut-rm@w3:p1');
  await release(AGY);
  assert.ok(calls.length > 2);
  for (const c of calls) {
    assert.ok(Array.isArray(c.args) && !c.shell, 'a list, never a shell');
    assert.ok(!c.args.some((a) => /label/.test(a)) , c.args.join(' '));
    assert.ok(['update', 'show'].includes(c.args[0]), c.args[0]);
  }
  assert.ok(calls.filter((c) => c.args[0] === 'update').every((c) => c.actor === 'agy:Film-cut-rm@w3:p1'), 'signed by the agent');
});

test('what is wrong is refused before bd is asked', async () => {
  for (const bead of ['--status=closed', '-x', 'a b', 'tt-1;ls', '../x', '']) {
    const no = await claim(ONE, bead);
    assert.equal(no.refused, true, bead);
    assert.match(no.text, /is not the id of a task/);
  }
  const no = await use(ONE, 'bead_claim', { project: '/etc', bead: id });
  assert.match(no.text, /does not know a project "\/etc"\. It knows: tidepool/);
  assert.match((await claim(NOBODY)).text, /does not run inside a session/);
  assert.match((await use(NOBODY, 'bead_ready', { project: 'nope' })).text, /does not know a project/);
  assert.equal(calls.length, 0);
  assert.match((await claim(ONE, 'tt-none')).text, /There is no task tt-none in tidepool/);
  assert.match((await release(ONE, 'tt-none')).text, /There is no task tt-none in tidepool/);
});

test('a finished bead cannot be claimed', async () => {
  bd(['close', id]);
  const no = await claim(ONE);
  assert.equal(no.refused, true);
  assert.match(no.text, /closed/);
  assert.equal(show(id).status, 'closed');
});

test('bead_ready lists what nobody has, and says what LaunchBox takes by itself', async () => {
  const own = add('Night work', '--labels=unattended', '--priority=1');
  await claim(ONE);
  const { text } = await use(TWO, 'bead_ready', { project: 'tidepool' });
  assert.ok(!text.includes(id), 'a taken one is not ready');
  assert.match(text, new RegExp(`${own}  P1  Night work  \\(LaunchBox starts this one by itself\\)`));
  await claim(TWO, own);
  assert.match((await release(TWO, own)).text, /LaunchBox may start it by itself now/);
  const byPath = await use(TWO, 'bead_ready', { project: dir });
  assert.match(byPath.text, /Night work/);
});
