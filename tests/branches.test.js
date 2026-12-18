// tests/branches.test.js
// Real git in a temp dir: fast-forward vs. not, dirty vs. clean, are git's semantics, and a
// fake that agrees with my reading of them proves only that I can type my reading twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBranches, parseBeadId, BranchError, unexpectedRefMoves } from '../lib/branches.js';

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
