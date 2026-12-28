// tests/branch-diff.test.js — lib/branch-diff.js on real git in a temp repo: what git runs because
// of a repo's config is git's behaviour, and a double would only repeat my reading of it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpDir } from './helpers.js';
import { createBranches } from '../lib/branches.js';
import { branchDiff, MAX_PATCH_BYTES, MAX_PATCH_LINES } from '../lib/branch-diff.js';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';

const BR = 'scheduler/r--sp-1';
const g = (cwd, ...args) => execFileSync(
  'git',
  ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
  { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
);

function commit(dir, files, msg) {
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  g(dir, 'add', '-A');
  g(dir, 'commit', '-q', '-m', msg);
}

// main holds `base`; the scheduler branch adds `change` on top. Ends on main.
function repo(change, base = { 'a.txt': 'one\n' }) {
  const dir = tmpDir('cs-branch-diff-');
  g(dir, 'init', '-q', '-b', 'main');
  commit(dir, base, 'init');
  g(dir, 'checkout', '-q', '-b', BR);
  commit(dir, change, 'change');
  g(dir, 'checkout', '-q', 'main');
  return dir;
}

const read = (dir, opts, branch = BR) => branchDiff(createBranches(), dir, branch, opts);

// The program leaves a file behind when it runs. A plain `git diff` must run it first, or the
// fixture proves nothing.
function assertNeverRuns(dir, mark) {
  g(dir, 'diff', `main...${BR}`);
  assert.ok(existsSync(mark), 'the fixture is live: a plain git diff runs the program');
  rmSync(mark);
  return read(dir).then((d) => {
    assert.equal(existsSync(mark), false, 'the program was not run');
    assert.match(d.patch, /^-one$/m);
    assert.match(d.patch, /^\+two$/m);
  });
}

test('a diff never runs a textconv filter from the repo', async () => {
  const dir = repo({ 'a.txt': 'two\n' }, { 'a.txt': 'one\n', '.gitattributes': '*.txt diff=evil\n' });
  const mark = join(tmpDir(), 'ran');
  g(dir, 'config', 'diff.evil.textconv', `touch '${mark}'; cat`);
  await assertNeverRuns(dir, mark);
});

test('a diff never runs an external diff driver from the repo', async () => {
  const attrs = { 'a.txt': 'one\n', '.gitattributes': '*.txt diff=evil\n' };
  for (const key of ['diff.external', 'diff.evil.command']) {
    const dir = repo({ 'a.txt': 'two\n' }, attrs);
    const mark = join(tmpDir(), 'ran');
    g(dir, 'config', key, `touch '${mark}'; true`);
    await assertNeverRuns(dir, mark);
  }
});

test('the answer is what the branch changed since it left main, file by file', async () => {
  const dir = repo(
    { 'a.txt': 'two\nthree\n', 'bin.dat': Buffer.from([0, 1, 2, 0]), 'tab\tname é.txt': 'x\n' },
  );
  commit(dir, { 'main-only.txt': 'later\n' }, 'main moved on');
  g(dir, 'config', 'color.diff', 'always');
  const d = await read(dir);
  assert.deepEqual(d.files, [
    { path: 'a.txt', add: 2, del: 1, binary: false },
    { path: 'bin.dat', add: 0, del: 0, binary: true },
    { path: 'tab\tname é.txt', add: 1, del: 0, binary: false },
  ]);
  assert.equal(d.truncated, false);
  assert.match(d.patch, /^\+three$/m);
  assert.doesNotMatch(d.patch, /main-only/, "main's own later work is not the branch's change");
  assert.equal(d.patch.includes('\x1b'), false, 'no colour codes');
});

test('a renamed file is listed as one removed and one added', async () => {
  const dir = repo({ 'keep.txt': 'k\n' });
  g(dir, 'checkout', '-q', BR);
  g(dir, 'mv', 'a.txt', 'b.txt');
  g(dir, 'commit', '-q', '-m', 'rename');
  g(dir, 'checkout', '-q', 'main');
  assert.deepEqual((await read(dir)).files.map((f) => [f.path, f.add, f.del]), [
    ['a.txt', 0, 1], ['b.txt', 1, 0], ['keep.txt', 1, 0],
  ]);
});

test('a patch stops at the line limit, and exactly the limit is not cut', async () => {
  // A new file's patch has 6 lines before its content.
  const fits = await read(repo({ 'new.txt': 'x\n'.repeat(MAX_PATCH_LINES - 6) }));
  assert.equal(fits.patch.split('\n').length - 1, MAX_PATCH_LINES);
  assert.equal(fits.truncated, false);

  const over = await read(repo({ 'new.txt': 'x\n'.repeat(MAX_PATCH_LINES - 5) }));
  assert.equal(over.patch.split('\n').length - 1, MAX_PATCH_LINES);
  assert.equal(over.truncated, true);
  assert.equal(over.files[0].add, MAX_PATCH_LINES - 5, 'the file list still counts every line');
});

test('a patch stops at the byte limit, on a whole line where there is one', async () => {
  const d = await read(repo({ 'new.txt': `${'é'.repeat(200)}\n`.repeat(1000) }));
  assert.equal(d.truncated, true);
  assert.ok(Buffer.byteLength(d.patch) <= MAX_PATCH_BYTES);
  assert.ok(Buffer.byteLength(d.patch) > MAX_PATCH_BYTES - 500);
  assert.ok(d.patch.endsWith('é\n'));

  // One endless line has no line end to stop at; a character is still never split.
  const one = await read(repo({ 'new.txt': 'é'.repeat(MAX_PATCH_BYTES) }));
  assert.equal(one.truncated, true);
  assert.ok(Buffer.byteLength(one.patch) <= MAX_PATCH_BYTES);
  assert.equal(one.patch.includes('\ufffd'), false);

  // Bytes that are not UTF-8 grow when decoded: the limit holds for what is sent.
  const latin = await read(repo({ 'new.txt': Buffer.alloc(MAX_PATCH_BYTES - 1000, 0xe9) }));
  assert.equal(latin.truncated, true);
  assert.ok(Buffer.byteLength(latin.patch) <= MAX_PATCH_BYTES);
});

test('git is killed once the limit is reached, not read to the end', async () => {
  const dir = repo({ 'new.txt': 'some line of text\n'.repeat(500_000) });
  const seen = [];
  const spawnFn = (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    const rec = { patch: !args.includes('--numstat'), bytes: 0, child };
    child.stdout.on('data', (c) => { rec.bytes += c.length; });
    seen.push(rec);
    return child;
  };
  assert.equal((await read(dir, { spawnFn })).truncated, true);
  const patch = seen.find((r) => r.patch);
  assert.equal(patch.child.signalCode, 'SIGKILL');
  assert.ok(patch.bytes < 1024 * 1024, `read ${patch.bytes} bytes of a 9 MB patch`);
});

test('a git that does not finish is killed and is an error, not an empty diff', async () => {
  const dir = repo({ 'a.txt': 'two\n' });
  const children = [];
  const spawnFn = (cmd, args, opts) => {
    const child = spawn('sleep', ['5'], opts);
    children.push(child);
    return child;
  };
  await assert.rejects(read(dir, { spawnFn, timeoutMs: 50 }), { name: 'BranchError', code: 'timeout' });
  assert.ok(children.some((c) => c.signalCode === 'SIGKILL'), 'killed, not waited for');
});

test('a failing git is an error, not an empty diff', async () => {
  const dir = repo({ 'a.txt': 'two\n' });
  const spawnFn = (cmd, args, opts) => spawn('git', ['not-a-command'], opts);
  await assert.rejects(read(dir, { spawnFn }), { name: 'BranchError', code: 'git' });
});

test('an unknown branch, and one outside scheduler/, are unknown-branch', async () => {
  const dir = repo({ 'a.txt': 'two\n' });
  g(dir, 'branch', 'feature', BR);
  for (const name of ['scheduler/nope', 'feature', 'main', `${BR}^`, '--output=x', 'toString']) {
    await assert.rejects(read(dir, {}, name), { name: 'BranchError', code: 'unknown-branch' }, name);
  }
});
