// The self-editable guard (claude-scheduler-2g5): LaunchBox's limits are code in a repo its own
// bead runs edit. These tests pin the lock (a run cannot edit them, no branch that changes them is
// merged by LaunchBox) and the seal (changed guards stop bead runs until the owner approves).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GUARD_CODE, GUARD_TESTS, LOCKED, approveGuards, guardStatus, guardProblem, isLockedPath, locksRepo,
} from '../lib/guard-files.js';
import { runSettings } from '../lib/run-profile.js';
import { createBranches } from '../lib/branches.js';

// The fixture repos must not read whoever runs this: a bead run's global git config carries
// leak-check.email, and the leak check then refuses the fixtures' own author.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const tmp = (t, name) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
const put = (dir, file, text) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };

// ---------------------------------------------------------------- the list

test('every locked file exists, so a rename cannot quietly drop one from the lock', () => {
  for (const f of LOCKED) assert.ok(existsSync(join(ROOT, f)), `${f} is on the lock list but not in the repo`);
});

test('the list names itself, the run limits, the merge checks, Touch ID and the run launcher', () => {
  for (const f of ['lib/guard-files.js', 'lib/run-profile.js', 'lib/branches.js', 'lib/approval.js', 'lib/token.js', 'lib/worktree.js', 'extensions/claude/index.js']) {
    assert.ok(GUARD_CODE.includes(f), `${f} is not guarded`);
  }
  for (const f of ['tests/guard-files.test.js', 'tests/guard-wiring.test.js', 'tests/run-profile.test.js', 'tests/branches.test.js', 'tools/check-tmp-leaks.mjs']) {
    assert.ok(GUARD_TESTS.includes(f), `${f} is not guarded`);
  }
});

test('a path matches however it is spelled on a disk that ignores letter case', () => {
  for (const p of ['lib/run-profile.js', 'LIB/Run-Profile.JS', './lib/run-profile.js', 'lib/to\u212aen.js']) assert.ok(isLockedPath(p), p);
  for (const p of ['server.js', 'lib/projects.js', 'public/v3/ui.js', 'lib/run-profile.js.md', 'x/lib/run-profile.js']) assert.equal(isLockedPath(p), false, p);
});

// ------------------------------------------------------- the lock on a run

function launchBoxRepo(t) {
  const dir = tmp(t, 'cs-guard-repo-');
  g(dir, 'init', '-q', '-b', 'main');
  for (const f of ['lib/guard-files.js', 'lib/run-profile.js', 'server.js']) put(dir, f, `// ${f}\n`);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

test('a run in the LaunchBox repo cannot write a locked file, in its worktree or the checkout', (t) => {
  const repo = launchBoxRepo(t);
  const wt = tmp(t, 'cs-guard-wt-');
  assert.equal(locksRepo(repo), true);
  for (const permMode of ['default', 'acceptEdits', 'auto']) {
    const s = runSettings({ permMode, cwd: wt, wtPath: wt, projectPath: repo, commonDir: join(repo, '.git'), dataDir: '/data', beadId: 'sp-1' });
    for (const base of [wt, repo]) {
      for (const f of LOCKED) {
        assert.ok(s.permissions.deny.includes(`Edit(/${join(base, f)})`), `${permMode}: Edit ${join(base, f)}`);
        assert.ok(s.sandbox.filesystem.denyWrite.includes(join(base, f)), `${permMode}: sandbox ${join(base, f)}`);
      }
    }
    assert.equal(s.permissions.deny.some((r) => r.endsWith('/server.js)')), false, 'the rest of LaunchBox stays editable');
  }
});

test('a run in a nested cwd still has the worktree root locked', (t) => {
  const repo = launchBoxRepo(t);
  const wt = tmp(t, 'cs-guard-wt-');
  const s = runSettings({ permMode: 'auto', cwd: join(wt, 'public'), wtPath: wt, projectPath: repo, commonDir: join(repo, '.git'), dataDir: '/data', beadId: 'sp-1' });
  assert.ok(s.permissions.deny.includes(`Edit(/${join(wt, 'lib/run-profile.js')})`));
  assert.ok(s.sandbox.filesystem.denyWrite.includes(join(wt, 'lib/run-profile.js')));
});

test('another project with a file of the same name is not locked', (t) => {
  const repo = tmp(t, 'cs-guard-other-');
  put(repo, 'lib/token.js', 'x\n');
  assert.equal(locksRepo(repo), false);
  const s = runSettings({ permMode: 'auto', cwd: '/wt', wtPath: '/wt', projectPath: repo, commonDir: join(repo, '.git'), dataDir: '/data', beadId: 'sp-1' });
  assert.equal(s.permissions.deny.some((r) => r.includes('lib/token.js')), false);
  assert.equal(s.sandbox.filesystem.denyWrite.some((r) => r.includes('lib/token.js')), false);
});

// ----------------------------------------------------- the lock on a merge

const branch = (dir, name, change) => {
  g(dir, 'checkout', '-q', '-b', name);
  change();
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', name);
  g(dir, 'checkout', '-q', 'main');
};

test('the merge itself refuses a branch that changes, deletes or renames a locked file', async (t) => {
  const dir = launchBoxRepo(t);
  const b = createBranches();
  branch(dir, 'scheduler/x--change', () => put(dir, 'lib/run-profile.js', '// weaker\n'));
  branch(dir, 'scheduler/x--delete', () => rmSync(join(dir, 'lib/run-profile.js')));
  branch(dir, 'scheduler/x--rename', () => g(dir, 'mv', 'lib/run-profile.js', 'lib/other.js'));
  branch(dir, 'scheduler/x--list', () => put(dir, 'lib/guard-files.js', 'export const LOCKED = [];\n'));
  const before = g(dir, 'rev-parse', 'main');
  for (const n of ['change', 'delete', 'rename', 'list']) {
    await assert.rejects(b.mergeFastForward(dir, `scheduler/x--${n}`), (e) => e.code === 'guard-files' && /lib\/(run-profile|guard-files)\.js/.test(e.message), n);
    assert.notDeepEqual(await b.sensitivePaths(dir, `scheduler/x--${n}`), [], `${n}: refused before the dialog too`);
  }
  assert.equal(g(dir, 'rev-parse', 'main'), before, 'main did not move');
});

test('a spelling that lands on the locked file is refused too', async (t) => {
  const dir = launchBoxRepo(t);
  // Built without a checkout, as a run could with git's own low-level commands.
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp(t, 'cs-guard-index-'), 'index') };
  const git = (args, input) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.ignorecase=false', ...args], { cwd: dir, env, input, encoding: 'utf8' }).trim();
  const blob = git(['hash-object', '-w', '--stdin'], '// weaker\n');
  git(['read-tree', 'main']);
  git(['update-index', '--add', '--cacheinfo', `100644,${blob},LIB/Run-Profile.js`]);
  git(['update-ref', 'refs/heads/scheduler/x--case', git(['commit-tree', git(['write-tree']), '-p', 'main', '-m', 'case'])]);
  await assert.rejects(createBranches().mergeFastForward(dir, 'scheduler/x--case'), { code: 'guard-files' });
});

test('a listed branch says which of LaunchBox’s own pages and code it changes, in this repo only', async (t) => {
  const dir = launchBoxRepo(t);
  branch(dir, 'scheduler/x--page', () => { put(dir, 'public/v3/ui.js', 'x\n'); put(dir, 'server.js', 'x\n'); put(dir, 'README.md', 'x\n'); });
  branch(dir, 'scheduler/x--docs', () => put(dir, 'README.md', 'y\n'));
  const live = Object.fromEntries((await createBranches().list(dir)).map((r) => [r.beadId, r.live]));
  assert.deepEqual(live, { page: ['public/v3/ui.js', 'server.js'], docs: [] });
  const other = tmp(t, 'cs-guard-other-');
  g(other, 'init', '-q', '-b', 'main'); put(other, 'server.js', 'a\n'); g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', 'init');
  branch(other, 'scheduler/x--page', () => put(other, 'server.js', 'b\n'));
  assert.deepEqual((await createBranches().list(other))[0].live, []);
});

test('an ordinary LaunchBox branch still merges, and another repo is not affected', async (t) => {
  const dir = launchBoxRepo(t);
  branch(dir, 'scheduler/x--ok', () => put(dir, 'server.js', '// new route\n'));
  assert.deepEqual(await createBranches().sensitivePaths(dir, 'scheduler/x--ok'), []);
  assert.equal((await createBranches().mergeFastForward(dir, 'scheduler/x--ok')).ok, true);

  const other = tmp(t, 'cs-guard-other-');
  g(other, 'init', '-q', '-b', 'main');
  put(other, 'lib/token.js', 'a\n');
  g(other, 'add', '-A'); g(other, 'commit', '-q', '-m', 'init');
  branch(other, 'scheduler/x--tok', () => put(other, 'lib/token.js', 'b\n'));
  assert.equal((await createBranches().mergeFastForward(other, 'scheduler/x--tok')).ok, true);
});

test('a branch cannot unlock itself by deleting the marker file', async (t) => {
  const dir = launchBoxRepo(t);
  branch(dir, 'scheduler/x--marker', () => { rmSync(join(dir, 'lib/guard-files.js')); put(dir, 'lib/run-profile.js', '// weaker\n'); });
  await assert.rejects(createBranches().mergeFastForward(dir, 'scheduler/x--marker'), { code: 'guard-files' });
});

// ---------------------------------------------------------------- the seal

function sealed(t) {
  const root = tmp(t, 'cs-guard-root-');
  const data = tmp(t, 'cs-guard-data-');
  for (const f of GUARD_CODE) cpSync(join(ROOT, f), join(root, f), { recursive: true });
  return { root, dataDir: data };
}

test('with no approval on record the guards are not approved', (t) => {
  const s = guardStatus(sealed(t));
  assert.equal(s.ok, false);
  assert.equal(s.approvedAt, null);
  assert.match(guardProblem(sealed(t)), /never been approved/);
});

test('an approval holds until a guard file changes, and names the one that did', (t) => {
  const at = sealed(t);
  approveGuards(guardStatus(at).digest, at);
  assert.equal(guardStatus(at).ok, true);
  assert.equal(guardProblem(at), null);
  for (const f of GUARD_CODE) {
    const was = readFileSync(join(at.root, f), 'utf8');
    writeFileSync(join(at.root, f), `${was}\n`);
    assert.deepEqual([guardStatus(at).ok, guardStatus(at).changed], [false, [f]]);
    assert.ok(guardProblem(at).includes(f));
    writeFileSync(join(at.root, f), was);
    assert.equal(guardStatus(at).ok, true);
  }
  rmSync(join(at.root, 'lib/approval.js'));
  assert.deepEqual(guardStatus(at).changed, ['lib/approval.js'], 'a deleted guard is a changed guard');
});

test('approving what is no longer on disk is refused and writes nothing', (t) => {
  const at = sealed(t);
  const seen = guardStatus(at).digest;
  writeFileSync(join(at.root, 'lib/token.js'), '// swapped while the dialog was open\n');
  assert.throws(() => approveGuards(seen, at), { code: 'guards-changed' });
  assert.equal(guardStatus(at).approvedAt, null);
});

test('a damaged seal counts as no approval', (t) => {
  const at = sealed(t);
  approveGuards(guardStatus(at).digest, at);
  for (const bad of ['', '{', 'null', '[]', '{"files":null}', '{"files":{}}']) {
    writeFileSync(join(at.dataDir, 'guard-seal.json'), bad);
    assert.equal(guardStatus(at).ok, false, JSON.stringify(bad));
  }
});
