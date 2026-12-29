// The calls to LaunchBox's guards that live in files bead runs MAY edit (server.js and
// lib/projects.js). This file is locked (lib/guard-files.js), so a branch that drops one of these
// calls goes red here and cannot also change the test. Each test asserts what happens to the repo,
// the bead or the data dir, not that a function was called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpData, tmpDir, extensions, agents, fakeBd, bdReadyRow } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { installRunHooks, runHooksDir } from '../lib/run-profile.js';
import { approveGuards, guardProblem, guardStatus } from '../lib/guard-files.js';
import { openDb, createProject, getProject, setSetting, updateProject } from '../lib/db.js';
import { createBeads } from '../lib/beads.js';
import { createBranches } from '../lib/branches.js';
import { createProjects, isRefTampered } from '../lib/projects.js';
import { createScheduler } from '../lib/scheduler.js';
import { createApp } from '../server.js';

// The fixture repos must not read whoever runs this: a bead run's global git config carries
// leak-check.email, and the leak check then refuses the fixtures' own author.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
const put = (dir, file, text) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };
const CONFIG = { enabled: true, autoLabel: 'unattended', cwd: '.', maxConcurrent: 1, gates: 'npm test', defaults: { timeoutMin: 30, model: 'default', notify: 'failure', permMode: 'default' } };

function fakeRunner(db) {
  const events = new EventEmitter();
  const starts = [];
  return {
    events, starts,
    start(job, trigger) {
      const id = `run-${starts.length + 1}`;
      db.prepare('INSERT INTO runs (id, jobId, status, trigger, createdAt) VALUES (?, ?, ?, ?, ?)').run(id, job.id, 'running', trigger, new Date().toISOString());
      starts.push(job);
      return { id, jobId: job.id, status: 'running', trigger };
    },
    getRunning: () => [], isRunning: () => false,
  };
}

// A LaunchBox-shaped repo behind the real app, git and guards; bd, the runner and Touch ID are doubles.
async function boot(t, { answer = { ok: true }, guards = null, row = {} } = {}) {
  const data = tmpData();
  ensureDirs();
  const repo = tmpDir('cs-wiring-');
  g(repo, 'init', '-q', '-b', 'main');
  for (const f of ['lib/guard-files.js', 'lib/run-profile.js', 'server.js']) put(repo, f, `// ${f}\n`);
  put(repo, '.scheduler.json', JSON.stringify(CONFIG));
  g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'init');
  const db = openDb(join(data, 'test.db'));
  const asked = [];
  const approval = {
    available: () => ({ ok: true, degraded: false, platform: 'darwin' }),
    request: async (spec) => { asked.push(spec); return answer; },
    events: new EventEmitter(),
  };
  const rows = JSON.stringify([bdReadyRow({ id: 'sp-1', labels: ['unattended'], ...row })]);
  const bd = fakeBd({
    '--version': { stdout: 'bd version 1.1.0 (Homebrew)' },
    where: { stdout: JSON.stringify({ path: join(repo, '.beads'), database_path: join(repo, '.beads/embeddeddolt') }) },
    ready: { stdout: rows }, show: { stdout: rows }, update: { stdout: rows },
  });
  const beads = createBeads({ db, execFileFn: bd });
  const runner = fakeRunner(db);
  const branches = createBranches();
  const projects = createProjects({ db, beads, runner, branches, guards, agents });
  const token = ensureToken();
  const app = createApp({
    db, runner, scheduler: createScheduler({ db, runner }), extensions, awake: null, approval, token,
    projects, beads, branches, uninstallFn: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { projects.stop(); server.close(); });
  const project = createProject(db, { name: 'repo', path: repo, state: 'active', config: CONFIG, beadsDir: join(repo, '.beads') });
  installRunHooks(project);
  const call = async (method, path, body, auth = `Bearer ${token}`) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: auth } : {}) }, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const branch = (name, file) => {
    g(repo, 'checkout', '-q', '-b', `scheduler/${name}`);
    put(repo, file, '// changed\n');
    g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', name); g(repo, 'checkout', '-q', 'main');
  };
  const merge = (name, auth) => call('POST', `/api/v2/projects/${project.id}/branches/${name}/merge`, {}, auth);
  return { db, repo, data, asked, bd, runner, projects, project, call, branch, merge, main: () => g(repo, 'rev-parse', 'main').trim() };
}

// -------------------------------------------------------- the merge route

test('merge: a branch that changes a limit is refused with no dialog, and main stays', async (t) => {
  const w = await boot(t);
  w.branch('x--weaker', 'lib/run-profile.js');
  const was = w.main();
  const r = await w.merge('x--weaker');
  assert.equal(r.status, 409);
  assert.match(r.body.error, /lib\/run-profile\.js/);
  assert.deepEqual(w.asked, []);
  assert.equal(w.main(), was);
});

test('merge: an ordinary branch lands only after the owner said yes', async (t) => {
  const no = await boot(t, { answer: { ok: false, code: 'approval_denied' } });
  no.branch('x--ok', 'server.js');
  const was = no.main();
  assert.notEqual((await no.merge('x--ok')).status, 200);
  assert.equal(no.asked.length, 1);
  assert.equal(no.asked[0].grace, false, 'a merge never rides on an earlier yes');
  assert.equal(no.main(), was);

  const yes = await boot(t);
  yes.branch('x--ok', 'server.js');
  assert.equal((await yes.merge('x--ok')).status, 200);
  assert.equal(yes.asked.length, 1);
});

test('merge: no token, a moved ref or a failed leak check each stop it', async (t) => {
  const w = await boot(t);
  w.branch('x--ok', 'server.js');
  const was = w.main();
  assert.equal((await w.merge('x--ok', null)).status, 401);
  setSetting(w.db, `refTampered:${w.project.id}`, '{}');
  assert.equal((await w.merge('x--ok')).body.code, 'ref-tampered');
  setSetting(w.db, `refTampered:${w.project.id}`, '');
  put(runHooksDir(w.project.id), 'leak-check/leak-check.sh', 'echo planted >&2; exit 1\n');
  assert.equal((await w.merge('x--ok')).body.code, 'leak-check');
  assert.deepEqual(w.asked, []);
  assert.equal(w.main(), was);
});

// ------------------------------------------------------- approving the seal

test('no page can approve the guards: only a start can (lib/live-check.js)', async (t) => {
  const w = await boot(t);
  const { body } = await w.call('GET', '/api/v2/guards');
  assert.equal(body.ok, false);
  assert.equal((await w.call('POST', '/api/v2/guards/approve', { digest: body.digest })).status, 404);
  assert.equal(w.asked.length, 0);
  assert.equal(guardStatus().ok, false);
});

// --------------------------------------------------------- starting a bead

test('no bead starts, and none is claimed, while the guards are not approved', async (t) => {
  const w = await boot(t, { guards: guardProblem });
  const r = await w.projects.pollProject(w.project.id);
  assert.equal(r.started.length, 0);
  assert.match(r.reasons.join(' '), /limits have never been approved/);
  assert.equal(w.runner.starts.length, 0);
  assert.equal(w.bd.calls.some((c) => c.args.includes('--claim')), false, 'the bead was not touched');
  approveGuards(guardStatus().digest);
  assert.equal((await w.projects.pollProject(w.project.id)).started.length, 1);
});

test('a started bead carries what the launcher confines it with, at the approved permission mode', async (t) => {
  const w = await boot(t);
  put(w.repo, '.scheduler.json', JSON.stringify({ ...CONFIG, gates: 'true', autoLabel: 'other', defaults: { ...CONFIG.defaults, permMode: 'auto' } }));
  await w.projects.pollProject(w.project.id);
  const p = w.runner.starts[0]?.params;
  assert.ok(p, 'the bead started');
  assert.deepEqual([p._beadId, p._projectId, p._projectPath, p._gates, p.permMode], ['sp-1', w.project.id, w.repo, 'npm test', 'default']);
  assert.equal(getProject(w.db, w.project.id).config.autoLabel, 'unattended');
});

test('a project whose agent sets no limits starts nothing and touches no bead', async (t) => {
  for (const agent of ['command', 'gone']) {
    const w = await boot(t);
    updateProject(w.db, w.project.id, { config: { ...CONFIG, agent } });
    put(w.repo, '.scheduler.json', JSON.stringify({ ...CONFIG, agent }));
    const r = await w.projects.pollProject(w.project.id);
    assert.equal(r.started.length, 0);
    assert.match(r.reasons.join(' '), new RegExp(`agent is "${agent}"`));
    assert.equal(w.runner.starts.length, 0);
    assert.equal(w.bd.calls.some((c) => c.args.includes('--claim')), false, 'the bead was not touched');
  }
});

test('a repo cannot change its agent while it is active, and the yes names an agent that is not Claude', async (t) => {
  const w = await boot(t);
  put(w.repo, '.scheduler.json', JSON.stringify({ ...CONFIG, agent: 'command' }));
  await w.projects.pollProject(w.project.id);
  assert.equal(w.runner.starts[0]?.type, 'claude');
  updateProject(w.db, w.project.id, { state: 'paused' });
  await w.call('PUT', `/api/projects/${w.project.id}`, { state: 'active' });
  assert.match(w.asked.at(-1).detail, /agent: command/);
});

test('a bead that a run created is not run', async (t) => {
  const w = await boot(t, { row: { created_by: 'launchbox-run' } });
  const r = await w.projects.pollProject(w.project.id);
  assert.equal(r.started.length, 0);
  assert.match(r.skipped[0].reason, /created by the scheduler/);
});

test('a run that moves main is caught, and nothing can be merged until it is looked at', async (t) => {
  const w = await boot(t);
  const [{ runId }] = (await w.projects.pollProject(w.project.id)).started;
  g(w.repo, 'commit', '-q', '--allow-empty', '-m', 'moved by the run');
  const done = new Promise((r) => w.projects.events.once('finished', r));
  w.runner.events.emit(`done:${runId}`, 'fail');
  await done;
  assert.equal(isRefTampered(w.db, w.project.id), true);
});

test('the launcher itself refuses a bead or a reviewer run while the guards are not approved', () => {
  tmpData();
  const claude = extensions.get('claude');
  installRunHooks({ id: 'p1', path: tmpDir('cs-wiring-') });
  const base = { prompt: 'p', model: 'default', _projectId: 'p1', _projectPath: '/repo', _commonDir: '/repo/.git' };
  const bead = { id: 'j', cwd: '/tmp', params: { ...base, permMode: 'auto', _beadId: 'sp-1', _gitIdentity: { name: 'Jane Doe', email: 'jane@example.com' } } };
  const review = { id: 'k', cwd: '/tmp', params: { ...base, _kind: 'triage', _triage: { tipSha: 'a'.repeat(40) } } };
  const start = (job) => claude.command(job, { setting: (k, d) => d });
  for (const job of [bead, review]) assert.throws(() => start(job), /limits have never been approved/);
  approveGuards(guardStatus().digest);
  for (const job of [bead, review]) assert.ok(start(job).args.includes('--settings'));
});

// main() binds the real port and data dir, so its own calls are read, not run.
test('the daemon hands its guards to the parts that ask them', () => {
  const src = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  assert.match(src, /createProjects\(\{ db, beads, runner, agents, worktrees, pause, branches, guards: guardProblem \}\)/);
  assert.match(src, /admit: \(job, trigger, opts\) => pause\?\.gate\(job, trigger, opts\) \?\? budget\.admit\(job, trigger, opts\)/);
  assert.match(src, /const app = createApp\(\{[^}]*\bprojects\b[^}]*\bbranches\b[^}]*\bapproval\b[^}]*\boriginPort: port\b[^}]*\}\);/);
});
