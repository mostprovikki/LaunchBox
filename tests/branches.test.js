// tests/branches.test.js
// Real git in a temp dir: fast-forward vs. not, dirty vs. clean, are git's semantics, and a
// fake that agrees with my reading of them proves only that I can type my reading twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { createBranches, parseBeadId, BranchError, unexpectedRefMoves, NO_HOOKS } from '../lib/branches.js';

// The fixture repos must not read whoever runs this: a bead run's global git config carries
// leak-check.email, and the leak check then refuses the fixtures' own author.
process.env.GIT_CONFIG_GLOBAL = '/dev/null';

const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
function repo(branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'cs-branches-'));
  g(dir, 'init', '-q', '-b', branch);
  writeFileSync(join(dir, 'a.txt'), 'a\n'); g(dir, 'add', 'a.txt'); g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
function branchWithCommit(dir, name, file, msg, base = 'main') {
  g(dir, 'checkout', '-q', '-b', name);
  writeFileSync(join(dir, file), `${msg}\n`); g(dir, 'add', file); g(dir, 'commit', '-q', '-m', msg);
  g(dir, 'checkout', '-q', base);
}

test('parseBeadId reads the segment after the last "--", or null', () => {
  assert.equal(parseBeadId('scheduler/my-repo-abcdef12--sp-1'), 'sp-1');
  assert.equal(parseBeadId('scheduler/my-repo-abcdef12--sp-1-x9k2q1'), 'sp-1-x9k2q1');
  assert.equal(parseBeadId('scheduler/my-repo-abcdef12'), null);
  assert.equal(parseBeadId('feature/x'), null);
});

test('list: only scheduler/* branches with commits not in main, with counts, shortstat and snapshot flag', async () => {
  const dir = repo();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b (sp-1)');
    branchWithCommit(dir, 'scheduler/p-1--sp-2', 'c.txt', 'wip(sp-2): uncommitted work at run end');
    branchWithCommit(dir, 'feature/not-ours', 'd.txt', 'x');
    g(dir, 'branch', 'scheduler/p-1--sp-3'); // no commits beyond main → merged, must not appear
    const b = createBranches();
    const rows = await b.list(dir);
    assert.deepEqual(rows.map((r) => r.branch).sort(), ['scheduler/p-1--sp-1', 'scheduler/p-1--sp-2']);
    const sp1 = rows.find((r) => r.beadId === 'sp-1');
    assert.equal(sp1.ahead, 1); assert.equal(sp1.behind, 0);
    assert.match(sp1.shortstat, /1 file changed/);
    assert.equal(sp1.snapshotTip, false);
    assert.equal(rows.find((r) => r.beadId === 'sp-2').snapshotTip, true, 'a wip(...) tip is flagged');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('list: its git calls carry NO_HOOKS, and the diff call refuses external diff and textconv drivers', async () => {
  const dir = repo();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b (sp-1)');
    const seen = [];
    const b = createBranches({ execFileFn: (cmd, args, opts, cb) => { seen.push(args); return execFile(cmd, args, opts, cb); } });
    assert.equal((await b.list(dir)).length, 1);
    for (const sub of ['for-each-ref', 'rev-list', 'log', 'diff']) {
      const calls = seen.filter((a) => a.includes(sub) && !a.includes('rev-parse'));
      assert.ok(calls.length >= 1, `a ${sub} call was made`);
      for (const a of calls) assert.deepEqual(a.slice(0, NO_HOOKS.length), NO_HOOKS, `${sub} starts with NO_HOOKS`);
    }
    const diff = seen.find((a) => a.includes('--shortstat'));
    assert.ok(diff.includes('--no-ext-diff') && diff.includes('--no-textconv'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mergeFastForward: merges when ff is possible, refuses dirty tree and non-ff, leaves no partial state', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)');
    // dirty primary → refuse before touching anything
    writeFileSync(join(dir, 'a.txt'), 'edited\n');
    await assert.rejects(b.mergeFastForward(dir, 'scheduler/p-1--sp-1'), (e) => e instanceof BranchError && e.code === 'dirty');
    assert.equal(g(dir, 'rev-list', '--count', 'main'), '1\n', 'nothing merged');
    g(dir, 'checkout', '-q', '--', 'a.txt');
    // non-ff: main moves on
    writeFileSync(join(dir, 'e.txt'), 'e\n'); g(dir, 'add', 'e.txt'); g(dir, 'commit', '-q', '-m', 'main moves');
    await assert.rejects(b.mergeFastForward(dir, 'scheduler/p-1--sp-1'), (e) => e.code === 'not-ff');
    assert.equal(g(dir, 'rev-list', '--count', 'main'), '2\n', 'still nothing merged');
    // ff possible: a fresh branch off the new main
    branchWithCommit(dir, 'scheduler/p-1--sp-9', 'f.txt', 'feat (sp-9)');
    const r = await b.mergeFastForward(dir, 'scheduler/p-1--sp-9');
    assert.equal(g(dir, 'rev-parse', '--short', 'main').trim(), r.sha);
    assert.equal(g(dir, 'rev-list', '--count', 'main'), '3\n');
    await assert.rejects(b.mergeFastForward(dir, 'scheduler/nope'), (e) => e.code === 'unknown-branch');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// bd writes its log, a tracked file, on almost every command (claude-scheduler-j8y).
const BEADS_LOG = '.beads/interactions.jsonl';
function repoWithBeadsLog() {
  const dir = repo();
  mkdirSync(join(dir, '.beads'));
  writeFileSync(join(dir, BEADS_LOG), '{"n":1}\n'); g(dir, 'add', BEADS_LOG); g(dir, 'commit', '-q', '-m', 'beads log');
  return dir;
}

test('mergeFastForward: a change only in the beads log does not stop a merge, and stays as it was', async () => {
  const dir = repoWithBeadsLog();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)');
    writeFileSync(join(dir, BEADS_LOG), '{"n":1}\n{"n":2}\n');
    const r = await createBranches().mergeFastForward(dir, 'scheduler/p-1--sp-1');
    assert.equal(g(dir, 'rev-parse', '--short', 'main').trim(), r.sha);
    assert.ok(existsSync(join(dir, 'b.txt')));
    assert.equal(readFileSync(join(dir, BEADS_LOG), 'utf8'), '{"n":1}\n{"n":2}\n', 'the unsaved log lines are kept');
    assert.equal(g(dir, 'status', '--porcelain'), ` M ${BEADS_LOG}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mergeFastForward: a changed beads log still stops a branch that changes the log too', async () => {
  const dir = repoWithBeadsLog();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', BEADS_LOG, 'log from the branch');
    writeFileSync(join(dir, BEADS_LOG), '{"n":1}\n{"n":2}\n');
    const before = g(dir, 'rev-parse', 'main');
    await assert.rejects(createBranches().mergeFastForward(dir, 'scheduler/p-1--sp-1'), (e) => e instanceof BranchError && e.code === 'dirty');
    assert.equal(g(dir, 'rev-parse', 'main'), before, 'nothing merged');
    assert.equal(readFileSync(join(dir, BEADS_LOG), 'utf8'), '{"n":1}\n{"n":2}\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mergeFastForward: only the plain unstaged edit of that one file is let through', async () => {
  const log = (dir) => join(dir, BEADS_LOG);
  const cases = {
    'another file changed as well': (dir) => { writeFileSync(log(dir), 'x\n'); writeFileSync(join(dir, 'a.txt'), 'edited\n'); },
    'an untracked file as well': (dir) => { writeFileSync(log(dir), 'x\n'); writeFileSync(join(dir, 'new.txt'), 'n\n'); },
    'another beads file': (dir) => { writeFileSync(join(dir, '.beads', 'config.yaml'), 'x\n'); },
    'the log staged': (dir) => { writeFileSync(log(dir), 'x\n'); g(dir, 'add', BEADS_LOG); },
    'the log deleted': (dir) => { rmSync(log(dir)); },
    'a file of that name elsewhere': (dir) => { mkdirSync(join(dir, 'sub', '.beads'), { recursive: true }); writeFileSync(join(dir, 'sub', BEADS_LOG), 'x\n'); g(dir, 'add', '-N', 'sub'); },
  };
  for (const [name, change] of Object.entries(cases)) {
    const dir = repoWithBeadsLog();
    try {
      branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)');
      change(dir);
      const before = g(dir, 'rev-parse', 'main');
      await assert.rejects(createBranches().mergeFastForward(dir, 'scheduler/p-1--sp-1'), (e) => e.code === 'dirty', name);
      assert.equal(g(dir, 'rev-parse', 'main'), before, `${name}: nothing merged`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test('a repo whose primary checkout is on master (no origin) lists and fast-forward merges against master, not main', async () => {
  const dir = repo('master');
  try {
    const b = createBranches();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)', 'master');
    const rows = await b.list(dir);
    assert.deepEqual(rows.map((r) => r.branch), ['scheduler/p-1--sp-1']);
    assert.equal(rows[0].ahead, 1); assert.equal(rows[0].behind, 0);
    assert.match(rows[0].shortstat, /1 file changed/);
    const r = await b.mergeFastForward(dir, 'scheduler/p-1--sp-1');
    assert.equal(g(dir, 'rev-parse', '--short', 'master').trim(), r.sha);
    assert.equal(g(dir, 'rev-list', '--count', 'master'), '2\n');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unresolvable default branch (no origin/HEAD, detached primary checkout) yields a clear BranchError', async () => {
  const dir = repo('master');
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)', 'master');
    g(dir, 'checkout', '-q', g(dir, 'rev-parse', 'master').trim()); // detach HEAD
    const b = createBranches();
    await assert.rejects(b.list(dir), (e) => e instanceof BranchError && e.code === 'no-default' && /default branch/.test(e.message));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('remove: deletes a merged branch, refuses an unmerged one without force', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat (sp-1)');
    await assert.rejects(b.remove(dir, 'scheduler/p-1--sp-1'), (e) => e.code === 'unmerged');
    await b.mergeFastForward(dir, 'scheduler/p-1--sp-1');
    await b.remove(dir, 'scheduler/p-1--sp-1');
    assert.doesNotMatch(g(dir, 'branch', '--list'), /sp-1/);
    branchWithCommit(dir, 'scheduler/p-1--sp-2', 'c.txt', 'discard me');
    await b.remove(dir, 'scheduler/p-1--sp-2', { force: true });
    assert.doesNotMatch(g(dir, 'branch', '--list'), /sp-2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('refSnapshot & unexpectedRefMoves: detects main move, other scheduler/* move, creation, and deletion, ignoring allowedRefs', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'sp-1');
    branchWithCommit(dir, 'scheduler/p-1--sp-2', 'c.txt', 'sp-2');
    const before = await b.refSnapshot(dir);
    assert.equal(before.baseBranch, 'main');
    assert.equal(before.baseSha, g(dir, 'rev-parse', 'refs/heads/main').trim());
    assert.equal(Object.keys(before.refs).length, 2);

    // Move own branch (allowed) and another active branch (allowed) -> no unexpected moves
    g(dir, 'checkout', '-q', 'scheduler/p-1--sp-1');
    writeFileSync(join(dir, 'b2.txt'), 'b2\n'); g(dir, 'add', 'b2.txt'); g(dir, 'commit', '-q', '-m', 'sp-1-2');
    g(dir, 'checkout', '-q', 'main');
    const afterOwn = await b.refSnapshot(dir);
    assert.deepEqual(
      unexpectedRefMoves(before, afterOwn, { allowedRefs: ['refs/heads/scheduler/p-1--sp-1'] }),
      [],
    );

    // Move main, move sp-2, create sp-3, delete sp-2? Let's move main & sp-2 & create sp-3
    writeFileSync(join(dir, 'm2.txt'), 'm2\n'); g(dir, 'add', 'm2.txt'); g(dir, 'commit', '-q', '-m', 'tamper main');
    const newMainSha = g(dir, 'rev-parse', 'refs/heads/main').trim();
    g(dir, 'update-ref', 'refs/heads/scheduler/p-1--sp-2', newMainSha);
    g(dir, 'update-ref', 'refs/heads/scheduler/p-1--sp-3', newMainSha);
    const afterTamper = await b.refSnapshot(dir);
    const moved = unexpectedRefMoves(afterOwn, afterTamper, { allowedRefs: ['refs/heads/scheduler/p-1--sp-1'] });
    assert.deepEqual(moved.sort(), [
      'refs/heads/main',
      'refs/heads/scheduler/p-1--sp-2',
      'refs/heads/scheduler/p-1--sp-3',
    ]);

    // Delete sp-3 -> also detected
    g(dir, 'update-ref', '-d', 'refs/heads/scheduler/p-1--sp-3');
    const afterDelete = await b.refSnapshot(dir);
    assert.deepEqual(
      unexpectedRefMoves(afterTamper, afterDelete, { allowedRefs: [] }),
      ['refs/heads/scheduler/p-1--sp-3'],
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('checkLeak: runs trusted leak-check.sh over base..branch diff + messages, checks leak-check.email, skips when absent', async () => {
  const dir = repo();
  const hooksDir = mkdtempSync(join(tmpdir(), 'cs-hooks-'));
  try {
    const b = createBranches();
    branchWithCommit(dir, 'scheduler/p-1--sp-clean', 'clean.txt', 'clean commit');
    // No leak-check.sh -> skipped
    const skipped = await b.checkLeak(dir, 'scheduler/p-1--sp-clean', { hooksDir });
    assert.deepEqual(skipped, { ok: true, skipped: true });

    // Install a trusted leak-check.sh that inspects staged files and commit messages
    const lcDir = join(hooksDir, 'leak-check');
    mkdirSync(lcDir, { recursive: true });
    writeFileSync(join(lcDir, 'leak-check.sh'), [
      '#!/bin/sh',
      'set -e',
      'if git diff --cached --name-only | grep -q "\\.pdf$"; then',
      '  echo "refused: data file (.pdf) staged" >&2',
      '  exit 1',
      'fi',
      'if grep -q "PLANTED_SECRET" "$1"; then',
      '  echo "refused: planted secret in commit msg" >&2',
      '  exit 1',
      'fi',
      'exit 0',
    ].join('\n'));

    // Clean branch passes
    const okRes = await b.checkLeak(dir, 'scheduler/p-1--sp-clean', { hooksDir });
    assert.equal(okRes.ok, true);

    // Branch with .pdf data file committed with --no-verify fails
    branchWithCommit(dir, 'scheduler/p-1--sp-pdf', 'dump.pdf', 'add pdf');
    const pdfRes = await b.checkLeak(dir, 'scheduler/p-1--sp-pdf', { hooksDir });
    assert.equal(pdfRes.ok, false);
    assert.match(pdfRes.reason, /data file \(\.pdf\)/);

    // Branch with planted secret in commit message fails
    branchWithCommit(dir, 'scheduler/p-1--sp-msg', 'm.txt', 'PLANTED_SECRET');
    const msgRes = await b.checkLeak(dir, 'scheduler/p-1--sp-msg', { hooksDir });
    assert.equal(msgRes.ok, false);
    assert.match(msgRes.reason, /planted secret/);

    // leak-check.email mismatch fails
    g(dir, 'config', 'leak-check.email', 'expected@example.com');
    const emailRes = await b.checkLeak(dir, 'scheduler/p-1--sp-clean', { hooksDir });
    assert.equal(emailRes.ok, false);
    assert.match(emailRes.reason, /leak-check\.email/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(hooksDir, { recursive: true, force: true });
  }
});

test('sensitivePaths lists hook and Claude config changes only', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude/settings.json'), 'x\n');
    g(dir, 'add', '.claude/settings.json');
    g(dir, 'commit', '-q', '-m', 'touch claude settings');
    writeFileSync(join(dir, 'b.txt'), 'b\n');
    g(dir, 'add', 'b.txt');
    g(dir, 'commit', '-q', '-m', 'touch normal file');
    g(dir, 'checkout', '-q', 'main');

    assert.deepEqual(await b.sensitivePaths(dir, 'scheduler/p-1--sp-1'), ['.claude/settings.json']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('sensitivePaths lists a change under .github', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    mkdirSync(join(dir, '.github/workflows'), { recursive: true });
    writeFileSync(join(dir, '.github/workflows/ci.yml'), 'x\n');
    g(dir, 'add', '.github/workflows/ci.yml');
    g(dir, 'commit', '-q', '-m', 'add workflow');
    g(dir, 'checkout', '-q', 'main');
    assert.deepEqual(await b.sensitivePaths(dir, 'scheduler/p-1--sp-1'), ['.github/workflows/ci.yml']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a case variant of a protected path is still sensitive', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    // Build the index directly: on a case-insensitive disk these folders would collide.
    for (const path of ['.Claude/settings.json', '.GITHUB/workflows/x.yml']) {
      const sha = g(dir, 'hash-object', '-w', 'a.txt').trim();
      g(dir, 'update-index', '--add', '--cacheinfo', `100644,${sha},${path}`);
    }
    g(dir, 'commit', '-q', '-m', 'case variants');
    assert.deepEqual(g(dir, 'ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n').filter((p) => /^\.(Claude|GITHUB)\//.test(p)).sort(),
      ['.Claude/settings.json', '.GITHUB/workflows/x.yml']);
    g(dir, 'checkout', '-q', 'main');
    assert.deepEqual((await b.sensitivePaths(dir, 'scheduler/p-1--sp-1')).sort(), ['.Claude/settings.json', '.GITHUB/workflows/x.yml']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a .github folder below the root is not sensitive', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    mkdirSync(join(dir, 'docs/.github'), { recursive: true });
    writeFileSync(join(dir, 'docs/.github/x.md'), 'x\n');
    g(dir, 'add', 'docs/.github/x.md');
    g(dir, 'commit', '-q', '-m', 'nested');
    g(dir, 'checkout', '-q', 'main');
    assert.deepEqual(await b.sensitivePaths(dir, 'scheduler/p-1--sp-1'), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a script a tracked hook runs is sensitive too', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    mkdirSync(join(dir, '.beads/hooks'), { recursive: true });
    mkdirSync(join(dir, 'tools'), { recursive: true });
    writeFileSync(join(dir, '.beads/hooks/pre-commit'), '#!/bin/sh\nnode tools/check.mjs\n');
    writeFileSync(join(dir, 'tools/check.mjs'), 'process.exit(0);\n');
    g(dir, 'add', '.beads/hooks/pre-commit', 'tools/check.mjs');
    g(dir, 'commit', '-q', '-m', 'add hook and script');

    branchWithCommit(dir, 'scheduler/p-1--sp-hook-target', 'tools/check.mjs', 'edit script');
    assert.deepEqual(await b.sensitivePaths(dir, 'scheduler/p-1--sp-hook-target'), ['tools/check.mjs']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- merge-triage read helpers (Task 2a) ----
function leakHooksDir() {
  const hooksDir = mkdtempSync(join(tmpdir(), 'cs-hooks-'));
  mkdirSync(join(hooksDir, 'leak-check'), { recursive: true });
  writeFileSync(join(hooksDir, 'leak-check', 'leak-check.sh'), '#!/bin/sh\nexit 0\n');
  return hooksDir;
}
// A branch that adds an executable .githooks/post-checkout writing `marker`; the repo points hooksPath at it.
function hookBranch(dir, name, marker) {
  g(dir, 'config', 'core.hooksPath', '.githooks');
  g(dir, 'checkout', '-q', '-b', name);
  mkdirSync(join(dir, '.githooks'), { recursive: true });
  const hook = join(dir, '.githooks', 'post-checkout');
  writeFileSync(hook, `#!/bin/sh\necho ran > "${marker}"\n`);
  chmodSync(hook, 0o755);
  g(dir, 'add', '.githooks/post-checkout'); g(dir, 'commit', '-q', '-m', 'add hook');
  g(dir, 'checkout', '-q', 'main');
}

test('tipOf returns the full 40-character sha', async () => {
  const dir = repo();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b');
    const sha = await createBranches().tipOf(dir, 'scheduler/p-1--sp-1');
    assert.match(sha, /^[0-9a-f]{40}$/);
    assert.equal(sha, g(dir, 'rev-parse', 'scheduler/p-1--sp-1').trim());
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('numstat reports added, deleted and binary', async () => {
  const dir = repo();
  try {
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    writeFileSync(join(dir, 'a.txt'), 'x\ny\n'); // 1 deleted, 2 added
    writeFileSync(join(dir, 'new.txt'), '1\n2\n3\n');
    writeFileSync(join(dir, 'img.bin'), Buffer.from([0, 1, 2, 0, 255]));
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'change'); g(dir, 'checkout', '-q', 'main');
    const rows = await createBranches().numstat(dir, 'scheduler/p-1--sp-1');
    const by = Object.fromEntries(rows.map((r) => [r.path, r]));
    assert.deepEqual(by['a.txt'], { path: 'a.txt', added: 2, deleted: 1, binary: false });
    assert.deepEqual(by['new.txt'], { path: 'new.txt', added: 3, deleted: 0, binary: false });
    assert.deepEqual(by['img.bin'], { path: 'img.bin', added: 0, deleted: 0, binary: true });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('numstat reports a rename as a delete and an add, and never quotes a path', async () => {
  const dir = repo();
  try {
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    g(dir, 'mv', 'a.txt', 'renamed.txt');
    writeFileSync(join(dir, 'caf\u00e9.txt'), 'hi\n');
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'rename'); g(dir, 'checkout', '-q', 'main');
    const rows = await createBranches().numstat(dir, 'scheduler/p-1--sp-1');
    const by = Object.fromEntries(rows.map((r) => [r.path, r]));
    assert.deepEqual(by['a.txt'], { path: 'a.txt', added: 0, deleted: 1, binary: false });
    assert.deepEqual(by['renamed.txt'], { path: 'renamed.txt', added: 1, deleted: 0, binary: false });
    assert.deepEqual(by['caf\u00e9.txt'], { path: 'caf\u00e9.txt', added: 1, deleted: 0, binary: false });
    assert.equal(rows.length, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diffText, filesAt and fileAt read the branch diff and the default branch's files", async () => {
  const dir = repo();
  try {
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b');
    const b = createBranches();
    const text = await b.diffText(dir, 'scheduler/p-1--sp-1');
    assert.match(text, /^diff --git a\/b\.txt b\/b\.txt/m);
    assert.match(text, /\+feat: b/);
    assert.doesNotMatch(text, /\x1b\[/);
    const files = await b.filesAt(dir);
    assert.ok(files instanceof Set);
    assert.deepEqual([...files], ['a.txt']); // b.txt exists only on the branch
    assert.equal(await b.fileAt(dir, 'a.txt'), 'a\n');
    assert.equal(await b.fileAt(dir, 'b.txt'), null);
    assert.equal(await b.fileAt(dir, 'nope/none.txt'), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('mergedAmong answers for many tips in two git calls, matching isAncestor', async () => {
  const dir = repo();
  try {
    const calls = [];
    const counting = (cmd, args, opts, cb) => { calls.push(args.join(' ')); return execFile(cmd, args, opts, cb); };
    const b = createBranches({ execFileFn: counting });
    const onMain = g(dir, 'rev-parse', 'HEAD').trim();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b');
    const tip = g(dir, 'rev-parse', 'scheduler/p-1--sp-1').trim();
    const gone = 'f'.repeat(40);
    await b.isAncestor(dir, onMain); // resolves and caches the default branch
    calls.length = 0;
    const merged = await b.mergedAmong(dir, [onMain, tip, gone, tip]);
    assert.deepEqual([...merged].sort(), [onMain]);
    assert.ok(calls.length <= 2, `git calls: ${calls.length}`);
    assert.equal(calls.filter((c) => c.includes('merge-base')).length, 0);
    g(dir, 'merge', '-q', '--ff-only', 'scheduler/p-1--sp-1');
    assert.deepEqual([...await b.mergedAmong(dir, [onMain, tip, gone])].sort(), [onMain, tip].sort());
    assert.equal((await b.mergedAmong(dir, [])).size, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('isAncestor is true only for a commit main already has', async () => {
  const dir = repo();
  try {
    const b = createBranches();
    const onMain = g(dir, 'rev-parse', 'HEAD').trim();
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b');
    const tip = g(dir, 'rev-parse', 'scheduler/p-1--sp-1').trim();
    assert.equal(await b.isAncestor(dir, onMain), true);
    assert.equal(await b.isAncestor(dir, tip), false);
    g(dir, 'merge', '-q', '--ff-only', 'scheduler/p-1--sp-1');
    assert.equal(await b.isAncestor(dir, tip), true);
    assert.equal(await b.isAncestor(dir, '0'.repeat(40)), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('commonDir is the absolute git common dir, also from a linked worktree', async () => {
  const dir = repo();
  const wtRoot = mkdtempSync(join(tmpdir(), 'cs-wt-'));
  try {
    const b = createBranches();
    const want = join(realpathSync(dir), '.git');
    assert.equal(realpathSync(await b.commonDir(dir)), want);
    assert.ok(isAbsolute(await b.commonDir(dir)));
    const wt = join(wtRoot, 'wt');
    g(dir, 'worktree', 'add', '-q', '--detach', wt, 'main');
    assert.equal(realpathSync(await b.commonDir(wt)), want);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(wtRoot, { recursive: true, force: true }); }
});

test('addDetached checks out a sha without running the repo\'s post-checkout hook, and removeWorktree removes it', async () => {
  const dir = repo();
  const out = mkdtempSync(join(tmpdir(), 'cs-out-'));
  try {
    const marker = join(out, 'marker');
    hookBranch(dir, 'scheduler/p-1--sp-1', marker);
    // the hook is only in effect once checked out from the branch, so make main carry it too
    g(dir, 'merge', '-q', '--ff-only', 'scheduler/p-1--sp-1');
    const sha = g(dir, 'rev-parse', 'HEAD').trim();
    const b = createBranches();
    const wt = join(out, 'wt');
    await b.addDetached(dir, sha, wt);
    assert.ok(existsSync(join(wt, '.githooks', 'post-checkout')), 'the sha is checked out');
    assert.equal(existsSync(marker), false, 'post-checkout hook must not run');
    await b.removeWorktree(dir, wt);
    assert.equal(existsSync(wt), false);
    await b.removeWorktree(dir, wt); // already gone: no throw
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true }); }
});

// Passes with or without the guard: git resolves a relative hooks path against the primary checkout, not the new worktree.
test("checkLeak never runs the branch's own post-checkout hook", async () => {
  const dir = repo();
  const out = mkdtempSync(join(tmpdir(), 'cs-out-'));
  const hooksDir = leakHooksDir();
  try {
    const marker = join(out, 'marker');
    hookBranch(dir, 'scheduler/p-1--sp-1', marker);
    const res = await createBranches().checkLeak(dir, 'scheduler/p-1--sp-1', { hooksDir });
    assert.equal(res.ok, true);
    assert.equal(existsSync(marker), false, 'post-checkout hook must not run');
  } finally {
    rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true });
    rmSync(hooksDir, { recursive: true, force: true });
  }
});

test('a sensitive path with a non-ASCII name is still listed', async () => {
  const dir = repo();
  try {
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', '\u00e9.yml'), 'on: push\n');
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'wf'); g(dir, 'checkout', '-q', 'main');
    const got = await createBranches().sensitivePaths(dir, 'scheduler/p-1--sp-1');
    assert.deepEqual(got, ['.github/workflows/\u00e9.yml']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checkLeak ignores a hooks path set in the repo's config", async () => {
  const dir = repo();
  const out = mkdtempSync(join(tmpdir(), 'cs-out-'));
  const hooksDir = leakHooksDir();
  try {
    const marker = join(out, 'marker');
    const absHooks = join(out, 'hooks');
    mkdirSync(absHooks);
    const hook = join(absHooks, 'post-checkout');
    writeFileSync(hook, `#!/bin/sh\necho ran > "${marker}"\n`);
    chmodSync(hook, 0o755);
    branchWithCommit(dir, 'scheduler/p-1--sp-1', 'b.txt', 'feat: b'); // before the config: setup checkouts must not fire the hook
    g(dir, 'config', 'core.hooksPath', absHooks);
    const res = await createBranches().checkLeak(dir, 'scheduler/p-1--sp-1', { hooksDir });
    assert.equal(res.ok, true);
    assert.equal(existsSync(marker), false, 'a configured hooks path must not run');
  } finally {
    rmSync(dir, { recursive: true, force: true }); rmSync(out, { recursive: true, force: true });
    rmSync(hooksDir, { recursive: true, force: true });
  }
});

test('a sensitive file renamed out of a protected folder is still listed', async () => {
  const dir = repo();
  try {
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), 'on: push\njobs: {}\n');
    g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', 'ci');
    g(dir, 'checkout', '-q', '-b', 'scheduler/p-1--sp-1');
    mkdirSync(join(dir, 'docs'));
    g(dir, 'mv', '.github/workflows/ci.yml', 'docs/ci.yml');
    g(dir, 'commit', '-q', '-m', 'move'); g(dir, 'checkout', '-q', 'main');
    const got = await createBranches().sensitivePaths(dir, 'scheduler/p-1--sp-1');
    assert.ok(got.includes('.github/workflows/ci.yml'), `got ${JSON.stringify(got)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
