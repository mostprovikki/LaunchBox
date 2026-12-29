import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { tmpData, tmpDir } from './helpers.js';
import {
  shq, allowedTools, denyRules, runSettings, runGitConfig, writeRunGitConfig, runHooksDir, installRunHooks, beadRunEnv,
} from '../lib/run-profile.js';
import { triageSettings } from '../lib/run-profile.js';
import { BD_RUN_ACTOR, isSchedulerActor } from '../lib/beads.js';

// claude-scheduler-3xc.2: what an unattended Claude run may do. The values are
// the plan's; the live probes that justify them are in the bead notes.
const ctx = { cwd: '/wt', projectPath: '/repo', commonDir: '/repo/.git', dataDir: '/data' };

test('shq survives every shell metacharacter', () => {
  for (const s of ['a b', "it's", 'x$(touch p)', 'back`tick`', 'semi;colon']) {
    assert.equal(execFileSync('/bin/zsh', ['-c', `printf %s ${shq(s)}`], { encoding: 'utf8' }), s);
  }
});

test('every bead-run profile is sandboxed and denies push, network and the data dir', () => {
  for (const permMode of ['default', 'acceptEdits', 'auto']) {
    const s = runSettings({ permMode, ...ctx });
    assert.deepEqual(JSON.parse(JSON.stringify(s)), s, 'serialisable');
    assert.equal(s.sandbox.enabled, true, `${permMode} is sandboxed`);
    assert.equal(s.sandbox.allowUnsandboxedCommands, false);
    assert.equal((s.sandbox.excludedCommands ?? []).includes('git'), false, 'git is never excluded');
    for (const r of ['Bash(git push:*)', 'Bash(curl:*)', "Bash(bd -C '/repo' create:*)", 'Read(//data/**)', 'Read(~/.gitconfig)']) {
      assert.ok(s.permissions.deny.includes(r), `${permMode} denies ${r}`);
    }
    assert.ok(s.sandbox.filesystem.denyWrite.includes('/wt/.scheduler.json'));
    assert.ok(s.sandbox.filesystem.denyWrite.includes('/repo/.git/hooks'));
    assert.ok(s.sandbox.filesystem.allowWrite.includes('/repo/.git'));
  }
  assert.equal(runSettings({ permMode: 'auto', ...ctx }).sandbox.autoAllowBashIfSandboxed, true);
  assert.equal(runSettings({ permMode: 'acceptEdits', ...ctx }).sandbox.autoAllowBashIfSandboxed, false);
});

// Step 0 probe: with the whole data dir in denyRead, every git command died on
// "unable to access <run gitconfig>", and the trusted hook could not be read.
// So the two run-owned dirs are carved back out, read-only, and nothing else is.
test('the sandbox can read the run gitconfig and hooks, but not the rest of the data dir', () => {
  const fs = runSettings({ permMode: 'auto', ...ctx }).sandbox.filesystem;
  assert.ok(fs.denyRead.includes('/data'), 'the token and the db stay unreadable');
  assert.deepEqual(fs.allowRead, ['/data/run-git', '/data/run-hooks']);
  assert.equal(fs.allowWrite.some((p) => p.startsWith('/data')), false, 'run-owned files are read-only to the run');
});

test("a bead run cannot read the broker's folder", () => {
  for (const permMode of ['default', 'acceptEdits', 'auto']) {
    const s = runSettings({ permMode, ...ctx });
    assert.ok(s.permissions.deny.includes('Read(~/.frontdesk/**)'), `${permMode} denies the Read rule`);
    assert.ok(s.sandbox.filesystem.denyRead.includes(join(homedir(), '.frontdesk')), `${permMode} sandbox denyRead`);
    assert.ok(s.sandbox.filesystem.denyRead.includes('/data'), `${permMode} still denies the data dir`);
  }
});

// claude-scheduler-12c: the owner's finance records sit outside the data dir and the
// credential folders, so a run could read them.
test("no run can read or edit the owner's private folders", () => {
  const dir = join(homedir(), 'Documents/Financials');
  const profiles = [
    ...['default', 'acceptEdits', 'auto'].map((permMode) => [permMode, runSettings({ permMode, ...ctx })]),
    ['triage', triageSettings(ctx)],
  ];
  for (const [name, s] of profiles) {
    for (const v of new Set([dir, existsSync(dir) ? realpathSync(dir) : dir])) {
      assert.ok(s.sandbox.filesystem.denyRead.includes(v), `${name} sandbox denyRead ${v}`);
      for (const tool of ['Read', 'Edit']) {
        assert.ok(s.permissions.deny.includes(`${tool}(//${v.slice(1)}/**)`), `${name} denies ${tool} in ${v}`);
      }
    }
    assert.equal((s.sandbox.filesystem.allowRead ?? []).some((p) => p.startsWith(dir)), false, `${name} carves nothing back`);
  }
});

test('default mode allows no edits and no git writes', () => {
  const a = allowedTools({ permMode: 'default', projectPath: '/repo', beadId: 'sp-1', gates: null });
  assert.equal(a.some((t) => /^(Edit|Write)$|git (add|commit)/.test(t)), false);
  assert.ok(a.includes("Bash(bd -C '/repo' update sp-1 --append-notes:*)"));
});

// Review C1: a bare Edit/Write allow is an allow everywhere. acceptEdits accepts
// edits in the working dir by itself; anything else is a prompt nobody answers.
test('acceptEdits and auto allow the git verbs and the gates command, and no bare file-tool rule', () => {
  for (const permMode of ['acceptEdits', 'auto']) {
    const a = allowedTools({ permMode, projectPath: '/repo', beadId: 'sp-1', gates: 'npm run check' });
    for (const t of ['Bash(git commit:*)', 'Bash(npm run check)']) assert.ok(a.includes(t), `${permMode} allows ${t}`);
    for (const t of ['Edit', 'Write', 'NotebookEdit']) assert.equal(a.includes(t), false, `${permMode} has no bare ${t}`);
    assert.equal(a.includes('Bash(npm test)'), false, 'the declared gates replace the default');
  }
  assert.ok(allowedTools({ permMode: 'auto', projectPath: '/repo', beadId: 'sp-1', gates: null }).includes('Bash(npm test)'));
});

test('a run gitconfig never lets git invent an identity and has no credential helper', () => {
  const t = runGitConfig({ name: 'Jane Doe', email: 'jane@example.com' });
  assert.match(t, /email = jane@example\.com/);
  assert.match(t, /useConfigOnly = true/);
  assert.match(t, /\[credential\]\s*\n\s*helper =\s*$/m);
  assert.match(t, /\[core\]\s*\n\s*askPass =\s*$/m);
  const none = runGitConfig({ name: null, email: null });
  assert.match(none, /useConfigOnly = true/, 'no identity -> git refuses instead of <login>@<host>');
  assert.doesNotMatch(none, /email =/);
});

// Step 0 probe: the trusted leak-check copy reads `git config leak-check.email`,
// which lives in the owner's global config that GIT_CONFIG_GLOBAL replaces — so
// every commit was refused "no expected address". Carried over from the repo's
// own resolved config, never derived from user.email.
test('a run gitconfig carries the leak-check address only when the project has one', () => {
  assert.match(runGitConfig({ name: 'Jane Doe', email: 'jane@example.com', leakCheckEmail: 'jane@example.org' }),
    /\[leak-check\]\s*\n\s*email = jane@example\.org/);
  assert.doesNotMatch(runGitConfig({ name: 'Jane Doe', email: 'jane@example.com' }), /leak-check/);
});

test('a run gitconfig refuses a value that would break out of its line', () => {
  assert.throws(() => runGitConfig({ name: 'Jane\n[core]\n\thooksPath = /x', email: 'jane@example.com' }), /line break/);
});

test('the run gitconfig is private to the owner', () => {
  const dir = tmpData();
  const p = writeRunGitConfig('job-1', { name: 'Jane Doe', email: 'jane@example.com' });
  assert.equal(p, join(dir, 'run-git', 'job-1.gitconfig'));
  assert.equal(statSync(join(dir, 'run-git')).mode & 0o777, 0o700);
  assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.match(readFileSync(p, 'utf8'), /jane@example\.com/);
});

test('the run hooks dir holds a commit-msg that runs only the trusted leak-check copy', () => {
  tmpData();
  const repo = tmpDir('cs-lc-');
  mkdirSync(join(repo, '.claude/skills/leak-check'), { recursive: true });
  writeFileSync(join(repo, '.claude/skills/leak-check/leak-check.sh'), 'exit 0\n');
  const { dir, sha256 } = installRunHooks({ id: 'p1', path: repo });
  assert.equal(dir, runHooksDir('p1'));
  const hook = readFileSync(join(dir, 'commit-msg'), 'utf8');
  assert.ok(hook.includes(join(dir, 'leak-check/leak-check.sh')));
  assert.equal(hook.includes(repo), false, 'never execs the repo copy');
  assert.equal(statSync(join(dir, 'commit-msg')).mode & 0o777, 0o700);
  assert.match(sha256, /^[0-9a-f]{64}$/);
  // A later edit to the repo copy must not reach the run: the copy is taken once.
  writeFileSync(join(repo, '.claude/skills/leak-check/leak-check.sh'), 'touch pwned\n');
  assert.equal(readFileSync(join(dir, 'leak-check/leak-check.sh'), 'utf8'), 'exit 0\n');
});

test('a project with no leak-check gets a commit-msg that just exits 0', () => {
  tmpData();
  const { dir } = installRunHooks({ id: 'p2', path: tmpDir('cs-nolc-') });
  assert.equal(readFileSync(join(dir, 'commit-msg'), 'utf8'), '#!/bin/sh\nexit 0\n');
});

// Step 0 probe: GIT_CONFIG_COUNT reaches the gates' own fixture repos, and the
// leak-check refused their commits. The hook checks the project's repo only.
test('the trusted hook checks commits to the project repo and leaves other repos alone', () => {
  tmpData();
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const repo = tmpDir('cs-lcr-');
  git(repo, 'init', '-q');
  mkdirSync(join(repo, '.claude/skills/leak-check'), { recursive: true });
  writeFileSync(join(repo, '.claude/skills/leak-check/leak-check.sh'), 'echo checked >&2; exit 3\n');
  const { dir } = installRunHooks({ id: 'p3', path: repo });
  const run = (cwd) => {
    try { execFileSync('sh', [join(dir, 'commit-msg'), 'msg'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] }); return 0; } catch (e) { return e.status; }
  };
  assert.equal(run(repo), 3, 'a commit to the project repo runs the leak-check');
  const fixture = tmpDir('cs-fx-');
  git(fixture, 'init', '-q');
  assert.equal(run(fixture), 0, 'a fixture repo the gates made is not checked');
  // A linked worktree shares the project's common dir, so its commits are checked.
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'i');
  const wt = join(tmpDir('cs-wt-'), 'w');
  git(repo, 'worktree', 'add', '-q', '-b', 'b1', wt);
  assert.equal(run(wt), 3, 'the bead worktree is the project repo');
  assert.equal(readFileSync(join(dir, 'commit-msg'), 'utf8').includes(join(repo, '.claude')), false, 'never execs the repo copy');
});

test('file-tool denies are absolute for the data dir and the primary checkout', () => {
  const deny = runSettings({ permMode: 'auto', ...ctx }).permissions.deny;
  for (const r of ['Edit(//data/**)', 'Edit(//repo/.scheduler.json)', 'Edit(//repo/.claude/**)', 'Edit(//repo/.beads/hooks/**)']) {
    assert.ok(deny.includes(r), `denies ${r}`);
  }
});

// Review I1: with extensions.worktreeConfig, a worktree's own config can set
// core.fsmonitor, which the daemon's unsandboxed `git status` would then run.
test('the run cannot write any worktree config', () => {
  const w = runSettings({ permMode: 'auto', ...ctx }).sandbox.filesystem.denyWrite;
  assert.ok(w.includes('/repo/.git/config.worktree'));
  assert.ok(w.includes('/repo/.git/worktrees/*/config.worktree'));
});

// Review M1: with no worktree root the run's cwd is the checkout, whose .beads
// is the real database dir — a deny there would cancel the allow.
test('with no worktree, bd can still write the real .beads; with one, the hollow copy is denied', () => {
  const flat = runSettings({ permMode: 'auto', ...ctx, cwd: '/repo' }).sandbox.filesystem;
  assert.ok(flat.allowWrite.includes('/repo/.beads'));
  assert.equal(flat.denyWrite.includes('/repo/.beads'), false);
  assert.ok(flat.denyWrite.includes('/repo/.beads/hooks'), 'its hooks dir stays denied');
  assert.ok(runSettings({ permMode: 'auto', ...ctx }).sandbox.filesystem.denyWrite.includes('/wt/.beads'));
  // An Edit deny becomes a sandbox write deny too (fix-round probe), so the
  // checkout's .beads gets no Edit deny either — only its hooks dir.
  const deny = runSettings({ permMode: 'auto', ...ctx, cwd: '/repo' }).permissions.deny;
  assert.equal(deny.some((r) => /^Edit\((\/\/repo\/)?\.beads\/\*\*\)$/.test(r)), false, deny.filter((r) => r.includes('.beads')).join(' '));
  assert.ok(deny.includes('Edit(//repo/.beads/hooks/**)'));
  assert.ok(runSettings({ permMode: 'auto', ...ctx }).permissions.deny.includes('Edit(//wt/.beads/**)'));
});

// Review M4: the id is interpolated into permission rules.
test('a bead id that is not a plain token is refused before it reaches a rule', () => {
  for (const beadId of ['sp-1) Bash(*', 'sp 1', '', null, 'a*b']) {
    assert.throws(() => allowedTools({ permMode: 'auto', projectPath: '/repo', beadId, gates: null }), /bead id/);
    if (beadId !== null) assert.throws(() => runSettings({ permMode: 'auto', ...ctx, beadId }), /bead id/);
  }
});

// Review M5: more bd verbs in the backstop, in both the bare and the -C form.
test('the bd backstop denies sql, delete, reopen and a status or label change on the run\'s bead', () => {
  const deny = runSettings({ permMode: 'auto', ...ctx, beadId: 'sp-1' }).permissions.deny;
  for (const r of ['Bash(bd sql:*)', "Bash(bd -C '/repo' delete:*)", 'Bash(bd reopen:*)']) {
    assert.ok(deny.includes(r), `denies ${r}`);
  }
  // The flag rules are checked by what they refuse, not by their text: the text that was pinned
  // here before (`... --status:*` after a `*`) never matched in the installed CLI.
  const hit = (cmd) => deny.some((r) => r.startsWith('Bash(') && bashRuleMatches(r, cmd));
  for (const cmd of ["bd -C '/repo' update sp-1 --status closed", "bd -C '/repo' update sp-1 --append-notes n --status closed",
    'bd update sp-1 --add-label x', 'bd update sp-1 --append-notes n --add-label x']) {
    assert.equal(hit(cmd), true, `refuses ${cmd}`);
  }
});

// ⚠️ probe: sandbox paths are globs, and no escape is documented.
test('a path with a glob character is refused, not turned into a pattern', () => {
  for (const bad of ['/repo[1]', '/re*po', '/rep?', '/r{a,b}']) {
    assert.throws(() => runSettings({ permMode: 'auto', ...ctx, projectPath: bad }), /glob character/);
    assert.throws(() => runSettings({ permMode: 'auto', ...ctx, cwd: bad }), /glob character/);
  }
  assert.throws(() => runSettings({ permMode: 'auto', ...ctx, commonDir: null }), /absolute commonDir/);
});

test('installRunHooks leaves prior trusted hooks intact when copying a broken symlink fails', () => {
  const data = tmpData();
  const repo = tmpDir('cs-atomic-');
  const lcDir = join(repo, '.claude/skills/leak-check');
  mkdirSync(lcDir, { recursive: true });
  writeFileSync(join(lcDir, 'leak-check.sh'), '#!/bin/sh\nexit 0\n');
  const first = installRunHooks({ id: 'p-atomic', path: repo });
  assert.equal(readFileSync(join(first.dir, 'leak-check/leak-check.sh'), 'utf8'), '#!/bin/sh\nexit 0\n');

  writeFileSync(join(lcDir, 'leak-check.sh'), '#!/bin/sh\nexit 99\n');
  symlinkSync('/nonexistent/target', join(lcDir, 'broken-link'));
  assert.throws(() => installRunHooks({ id: 'p-atomic', path: repo }));

  assert.equal(existsSync(join(first.dir, 'commit-msg')), true, 'prior commit-msg remains');
  assert.equal(readFileSync(join(first.dir, 'leak-check/leak-check.sh'), 'utf8'), '#!/bin/sh\nexit 0\n', 'prior leak-check copy remains intact');
  assert.deepEqual(readdirSync(join(data, 'run-hooks')), ['p-atomic'], 'no staging or backup dir left behind');
});

test('runSettings denies Edit and denyWrite on commonDir config, hooks, config.worktree, commondir, gitdir and worktree .git', () => {
  const s = runSettings({ permMode: 'auto', ...ctx, commonDir: '/common' });
  const deny = s.permissions.deny;
  const w = s.sandbox.filesystem.denyWrite;
  for (const r of [
    'Edit(.git)', 'Edit(.git/**)',
    'Edit(//repo/.git)', 'Edit(//repo/.git/**)',
    'Edit(//wt/.git)', 'Edit(//wt/.git/**)',
    'Edit(//common/config)', 'Edit(//common/config.worktree)', 'Edit(//common/hooks/**)',
    'Edit(//common/worktrees/*/config.worktree)', 'Edit(//common/worktrees/*/commondir)', 'Edit(//common/worktrees/*/gitdir)',
  ]) {
    assert.ok(deny.includes(r), `denies ${r}`);
  }
  for (const p of [
    '/wt/.git', '/repo/.git',
    '/common/config', '/common/hooks', '/common/config.worktree',
    '/common/worktrees/*/config.worktree', '/common/worktrees/*/commondir', '/common/worktrees/*/gitdir',
  ]) {
    assert.ok(w.includes(p), `denyWrite includes ${p}`);
  }
});

test('denyRules blocks status, label, assignee, owner and claim flags even after --append-notes', () => {
  const deny = denyRules({ projectPath: '/repo', dataDir: '/data', beadId: 'sp-1' });
  for (const b of ['bd', "bd -C '/repo'"]) {
    for (const f of ['--status', '--add-label', '--remove-label', '--set-labels', '--claim', '--assignee', '--owner']) {
      assert.ok(deny.includes(`Bash(${b} update sp-1 ${f}*)`), `blocks leading ${f} on ${b}`);
      assert.ok(deny.includes(`Bash(${b} update sp-1 * ${f}*)`), `blocks trailing ${f} on ${b}`);
      const hit = (cmd) => deny.some((r) => r.startsWith('Bash(') && bashRuleMatches(r, cmd));
      assert.equal(hit(`${b} update sp-1 ${f} x --append-notes n`), true, `refuses leading ${f} on ${b}`);
      assert.equal(hit(`${b} update sp-1 --append-notes n ${f} x`), true, `refuses trailing ${f} on ${b}`);
      assert.equal(hit(`${b} update sp-1 --append-notes n ${f}`), true, `refuses a last ${f} on ${b}`);
    }
  }
});

// How the installed CLI matches a Bash rule, from live probes on 2026-12-23 (claude 2.1.357, the
// bead-run flags, harmless echo commands):
//   Bash(X:*)  with no * inside X: the command starts with X.            (curl:* refused `curl --version`)
//   Bash(X:*)  with a * inside X:  NEVER matches.                         (`echo bb * --t2:*` let `echo bb x --t2 y` through)
//   Bash(P)    with * anywhere:    a whole-command glob, * is any text.   (`echo hh * --t8*` refused `--t8 y`, `--t8=y` and a last `--t8`)
function bashRuleMatches(rule, cmd) {
  const m = /^Bash\((.*)\)$/s.exec(rule);
  assert.ok(m, `not a Bash rule: ${rule}`);
  const pat = m[1];
  if (pat.endsWith(':*')) {
    const prefix = pat.slice(0, -2);
    return prefix.includes('*') ? false : cmd.startsWith(prefix);
  }
  const esc = (t) => t.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${pat.split('*').map(esc).join('.*')}$`, 's').test(cmd);
}
const runDeny = () => denyRules({ projectPath: '/repo', dataDir: '/data', beadId: 'sp-1' });
const refused = (cmd) => runDeny().some((r) => r.startsWith('Bash(') && bashRuleMatches(r, cmd));
const note = (tail) => `bd -C '/repo' update sp-1 --append-notes "ok" ${tail}`;

test('a bead run cannot rewrite its bead\'s title, description, acceptance or design', () => {
  for (const f of ['--title', '--description', '--acceptance', '--design', '--design-file', '--body-file', '--stdin', '--notes', '--spec-id', '--metadata', '--set-metadata', '--external-ref']) {
    assert.equal(refused(note(`${f} x`)), true, `${f} after --append-notes is refused`);
    assert.equal(refused(note(`${f}=x`)), true, `${f}=x after --append-notes is refused`);
    assert.equal(refused(`bd update sp-1 ${f} x --append-notes y`), true, `${f} before --append-notes is refused (plain bd)`);
  }
});

test('the short forms of status, assignee, description, type and priority are denied too', () => {
  for (const f of ['-s', '-a', '-d', '-t', '-p', '-e']) {
    assert.equal(refused(note(`${f} x`)), true, `${f} x refused`);
    assert.equal(refused(note(`${f}=x`)), true, `${f}=x refused`);
    assert.equal(refused(note(`${f}closed`)), true, `glued ${f}closed refused`);
    assert.equal(refused(`bd -C '/repo' update sp-1 ${f} x --append-notes y`), true, `${f} before the note refused`);
  }
});

test('a run cannot redirect bd to another database or directory, or change the actor', () => {
  for (const f of ['--db', '-C', '--directory', '--global', '--actor', '--dolt-auto-commit', '--sandbox']) {
    assert.equal(refused(note(`${f} /elsewhere`)), true, `${f} refused`);
    assert.equal(refused(note(`${f}=/elsewhere`)), true, `${f}=... refused`);
  }
});

test('every flag of bd update except the allowed ones is on the deny list', () => {
  // Copied from `bd update --help`, bd 1.1.0 (local and global flags).
  const help = [
    '--acceptance', '--add-label', '--allow-empty-description', '--append-notes', '-a', '--assignee', '--await-id',
    '--body-file', '--claim', '--defer', '-d', '--description', '--design', '--design-file', '--due', '--ephemeral',
    '-e', '--estimate', '--external-ref', '-h', '--help', '--history', '--metadata', '--no-history', '--notes', '--parent',
    '--persistent', '-p', '--priority', '--remove-label', '--session', '--set-labels', '--set-metadata', '--spec-id',
    '-s', '--status', '--stdin', '--title', '-t', '--type', '--unset-metadata',
    '--actor', '--db', '-C', '--directory', '--dolt-auto-commit', '--global', '--ignore-schema-skew', '--json',
    '--profile', '-q', '--quiet', '--readonly', '--sandbox', '-v', '--verbose',
  ];
  const allowed = new Set(['--append-notes', '-h', '--help', '--ignore-schema-skew', '--json', '--profile', '-q', '--quiet', '--readonly', '-v', '--verbose']);
  for (const f of help) {
    assert.equal(refused(note(`${f} x`)), !allowed.has(f), `${f}: ${allowed.has(f) ? 'allowed' : 'denied'}`);
  }
  // Live check against the installed bd, when there is one.
  let live = null;
  try { live = execFileSync('bd', ['update', '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }); } catch { /* no bd here */ }
  if (live) {
    const flags = [...live.matchAll(/^\s+(?:(-\w), )?(--[\w-]+)/gm)].flatMap((m) => [m[1], m[2]].filter(Boolean));
    assert.ok(flags.length > 30, 'parsed the live help');
    for (const f of flags) {
      assert.equal(refused(note(`${f} x`)), !allowed.has(f), `live bd flag ${f}: ${allowed.has(f) ? 'allowed' : 'denied'}`);
    }
  }
});

test('an ordinary note is still allowed', () => {
  assert.equal(refused(`bd -C '/repo' update sp-1 --append-notes "run: gates passed — branch scheduler/x"`), false);
  assert.equal(refused(`bd -C '/repo' update sp-1 --append-notes "retry after re-run; ran the --dry-run build and a one-off -x probe" --json`), false);
  assert.equal(refused(`bd -C '/repo' update sp-1 --append-notes "gates passed" -q`), false);
  // Known cost: a note with a word that starts with a denied short flag is refused.
  assert.equal(refused(`bd -C '/repo' update sp-1 --append-notes "ran mkdir -p out"`), true);
});

test('denyRules and runSettings refuse parentheses and newlines in paths', () => {
  for (const bad of ['/repo(1)', '/repo)1', '/repo\n/x', '/repo\r/x', 'relative/path']) {
    for (const field of ['projectPath', 'cwd', 'commonDir', 'dataDir', 'wtPath']) {
      assert.throws(() => runSettings({ permMode: 'auto', ...ctx, [field]: bad }), /glob character|absolute/);
    }
    for (const field of ['projectPath', 'dataDir', 'cwd', 'commonDir', 'wtPath']) {
      assert.throws(() => denyRules({ projectPath: '/repo', dataDir: '/data', [field]: bad }), /glob character|absolute/);
    }
  }
  assert.ok(Array.isArray(denyRules({ projectPath: '/repo', dataDir: '/data' })));
});

test('runSettings protects worktree root protected files even when config.cwd is a nested subdirectory', () => {
  const s = runSettings({
    permMode: 'auto',
    cwd: '/wt/packages/app',
    wtPath: '/wt',
    projectPath: '/repo',
    commonDir: '/repo/.git',
    dataDir: '/data',
  });
  const deny = s.permissions.deny;
  const w = s.sandbox.filesystem.denyWrite;
  for (const p of ['.scheduler.json', '.claude/**', '.beads/**', '.mcp.json', '.codex/**', '.gitattributes', '.git', '.git/**']) {
    assert.ok(deny.includes(`Edit(//wt/${p})`), `denies worktree root ${p}`);
  }
  for (const p of ['.beads/**', '.git', '.git/**']) {
    assert.ok(deny.includes(`Edit(//wt/packages/app/${p})`), `denies nested cwd ${p}`);
  }
  for (const p of [
    '/wt/.scheduler.json', '/wt/.claude', '/wt/.beads', '/wt/.git',
    '/wt/packages/app/.scheduler.json', '/wt/packages/app/.beads', '/wt/packages/app/.git',
    '/repo/.scheduler.json',
  ]) {
    assert.ok(w.includes(p), `denyWrite includes ${p}`);
  }
  assert.equal(new Set(w).size, w.length, 'denyWrite entries are deduplicated');
});

test('runSettings adds physical-path denies alongside logical ones for symlinks and preserves no-worktree .beads', () => {
  const base = tmpDir('cs-sym-');
  mkdirSync(join(base, 'real/repo/.git'), { recursive: true });
  mkdirSync(join(base, 'real/repo/.beads'), { recursive: true });
  mkdirSync(join(base, 'real/wt'), { recursive: true });
  mkdirSync(join(base, 'real/data'), { recursive: true });
  const rRoot = realpathSync(join(base, 'real'));
  const linkRoot = join(base, 'link');
  symlinkSync(rRoot, linkRoot);

  const s = runSettings({
    permMode: 'auto',
    cwd: join(linkRoot, 'wt'),
    wtPath: join(linkRoot, 'wt'),
    projectPath: join(linkRoot, 'repo'),
    commonDir: join(rRoot, 'repo/.git'),
    dataDir: join(linkRoot, 'data'),
  });
  const deny = s.permissions.deny;
  const fs = s.sandbox.filesystem;
  assert.ok(deny.includes(`Edit(//${rRoot.replace(/^\/+/, '')}/wt/.git)`), 'physical wt .git denied');
  assert.ok(deny.includes(`Edit(//${linkRoot.replace(/^\/+/, '')}/wt/.git)`), 'logical wt .git denied');
  assert.ok(fs.denyWrite.includes(join(rRoot, 'wt/.scheduler.json')), 'physical wt denyWrite');
  assert.ok(fs.denyWrite.includes(join(linkRoot, 'wt/.scheduler.json')), 'logical wt denyWrite');
  assert.ok(fs.denyRead.includes(join(rRoot, 'data')), 'physical dataDir denyRead');
  assert.ok(fs.allowRead.includes(join(rRoot, 'data/run-git')), 'physical run-git readable');

  // No-worktree where cwd is physical and projectPath is logical symlink: real .beads must remain writable
  const flat = runSettings({
    permMode: 'auto',
    cwd: join(rRoot, 'repo'),
    wtPath: join(rRoot, 'repo'),
    projectPath: join(linkRoot, 'repo'),
    commonDir: join(rRoot, 'repo/.git'),
    dataDir: join(linkRoot, 'data'),
  });
  assert.equal(flat.sandbox.filesystem.denyWrite.includes(join(rRoot, 'repo/.beads')), false);
  assert.equal(flat.permissions.deny.includes(`Edit(//${rRoot.replace(/^\/+/, '')}/repo/.beads/**)`), false);
});

test('a bead run env drops everything outside the allowlist', () => {
  const env = beadRunEnv({ PATH: '/bin', HOME: '/h', AWS_SECRET_ACCESS_KEY: 's', LB_DATA: '/d', ANTHROPIC_MODEL: 'm' }, { GIT_CONFIG_NOSYSTEM: '1' }, ['ANTHROPIC_']);
  assert.deepEqual(Object.keys(env).sort(), ['ANTHROPIC_MODEL', 'GIT_CONFIG_NOSYSTEM', 'HOME', 'PATH']);
});

test('an agent run writes beads as the run actor, which the poller treats as the scheduler', () => {
  const env = beadRunEnv({ PATH: '/bin', BEADS_ACTOR: 'jane' }, { BEADS_ACTOR: BD_RUN_ACTOR });
  assert.equal(env.BEADS_ACTOR, 'launchbox-run');
  assert.equal(isSchedulerActor(BD_RUN_ACTOR), true);
});

// --- claude-scheduler-6mx: a bead run's own worktree under the data dir ---
function dataWithWorktrees() {
  const data = tmpDir('cs-6mx-data-');
  writeFileSync(join(data, 'token'), 't');
  mkdirSync(join(data, 'logs'));
  writeFileSync(join(data, 'logs', 'a.log'), 'x');
  mkdirSync(join(data, 'worktrees', 'mine'), { recursive: true });
  mkdirSync(join(data, 'worktrees', 'other'));
  return data;
}
const profileArgs = (data, wt) => ({
  projectPath: '/repo', dataDir: data, beadId: 'sp-1', cwd: wt, commonDir: '/repo/.git', wtPath: wt,
});

test('a bead run in a worktree under the data dir can read and edit its worktree, and nothing else there', () => {
  const data = dataWithWorktrees();
  const wt = join(data, 'worktrees', 'mine');
  const deny = denyRules(profileArgs(data, wt));
  const variants = [...new Set([data, realpathSync(data)])];
  for (const v of variants) {
    const b = `//${v.slice(1)}`;
    for (const tool of ['Read', 'Edit']) {
      for (const r of [`${tool}(${b}/token)`, `${tool}(${b}/logs/**)`, `${tool}(${b}/worktrees/other/**)`]) {
        assert.ok(deny.includes(r), `denied: ${r}`);
      }
      for (const r of [`${b}/**`, `${b}/worktrees`, `${b}/worktrees/**`, `${b}/worktrees/mine`, `${b}/worktrees/mine/**`]) {
        assert.equal(deny.includes(`${tool}(${r})`), false, `not denied: ${tool}(${r})`);
      }
    }
    assert.ok(deny.includes(`Edit(${b}/worktrees/mine/.git)`), 'worktree .git still protected');
  }
  assert.ok(deny.some((r) => r.startsWith('Edit(') && r.includes('/.git')), 'git protected');
});

test('a bead run outside the data dir keeps the whole data dir denied', () => {
  const data = dataWithWorktrees();
  const wt = join(tmpDir('cs-6mx-out-'), 'wt');
  mkdirSync(wt);
  const deny = denyRules(profileArgs(data, wt));
  for (const v of new Set([data, realpathSync(data)])) {
    assert.ok(deny.includes(`Read(//${v.slice(1)}/**)`));
    assert.ok(deny.includes(`Edit(//${v.slice(1)}/**)`));
  }
});

test('a bead run with no worktree keeps the whole data dir denied', () => {
  const data = dataWithWorktrees();
  const deny = denyRules({ projectPath: '/repo', dataDir: data, beadId: 'sp-1', wtPath: null });
  for (const v of new Set([data, realpathSync(data)])) {
    assert.ok(deny.includes(`Read(//${v.slice(1)}/**)`));
    assert.ok(deny.includes(`Edit(//${v.slice(1)}/**)`));
  }
});

test('the sandbox lets a bead run read its worktree under the data dir', () => {
  const data = dataWithWorktrees();
  const wt = join(data, 'worktrees', 'mine');
  const s = runSettings({ permMode: 'auto', cwd: wt, projectPath: '/repo', commonDir: '/repo/.git', dataDir: data, beadId: 'sp-1', wtPath: wt });
  const fs = s.sandbox.filesystem;
  for (const v of new Set([data, realpathSync(data)])) {
    assert.ok(fs.allowRead.includes(join(v, 'worktrees', 'mine')), 'worktree readable');
    assert.ok(fs.allowRead.includes(join(v, 'run-git')));
    assert.ok(fs.allowRead.includes(join(v, 'run-hooks')));
    assert.ok(fs.denyRead.includes(v), 'data dir still denied');
  }
});

test('a bead run is never given the data dir itself as its worktree', () => {
  const data = dataWithWorktrees();
  assert.throws(() => denyRules(profileArgs(data, data)));
});

test('the reviewer still cannot edit anything under the data dir', () => {
  const data = dataWithWorktrees();
  const wt = join(data, 'worktrees', 'mine');
  const s = triageSettings({ cwd: wt, projectPath: '/repo', commonDir: '/repo/.git', dataDir: data });
  for (const v of new Set([data, realpathSync(data)])) {
    assert.ok(s.permissions.deny.includes(`Edit(//${v.slice(1)}/**)`));
  }
});

// --- claude-scheduler-6mx part 2: git must write to the primary's common dir ---
function projectWithGit() {
  const pp = tmpDir('cs-6mx-pp-');
  mkdirSync(join(pp, '.git'));
  const wt = join(tmpDir('cs-6mx-wt-'), 'wt');
  mkdirSync(wt);
  return { pp, wt, common: join(pp, '.git'), data: tmpDir('cs-6mx-d-') };
}
const vars = (p) => [...new Set([p, realpathSync(p)])];

test("a bead run's git can write to the common dir, but not to its config, hooks or worktree admin files", () => {
  const { pp, wt, common, data } = projectWithGit();
  const a = { projectPath: pp, dataDir: data, beadId: 'sp-1', cwd: wt, commonDir: common, wtPath: wt };
  const deny = denyRules(a);
  const s = runSettings({ permMode: 'auto', ...a });
  const fs = s.sandbox.filesystem;
  for (const v of vars(pp)) {
    const b = `//${v.slice(1)}`;
    assert.equal(deny.includes(`Edit(${b}/.git)`), false, 'no Edit .git');
    assert.equal(deny.includes(`Edit(${b}/.git/**)`), false, 'no Edit .git/**');
    assert.equal(fs.denyWrite.includes(join(v, '.git')), false, 'denyWrite lacks .git');
    for (const p of ['config', 'config.worktree', 'hooks/**', 'worktrees/*/config.worktree', 'worktrees/*/commondir', 'worktrees/*/gitdir']) {
      assert.ok(deny.includes(`Edit(${b}/.git/${p})`), `Edit ${p}`);
    }
    for (const p of ['config', 'hooks', 'config.worktree', 'worktrees/*/config.worktree', 'worktrees/*/commondir', 'worktrees/*/gitdir']) {
      assert.ok(fs.denyWrite.includes(join(v, '.git', p)), `denyWrite ${p}`);
    }
  }
  assert.ok(fs.allowWrite.includes(common), 'common dir writable');
});

test('a checkout whose .git is not the common dir keeps its .git protected', () => {
  const { pp, wt, common, data } = projectWithGit();
  const a = { projectPath: pp, dataDir: data, beadId: 'sp-1', cwd: wt, commonDir: common, wtPath: wt };
  const deny = denyRules(a);
  const fs = runSettings({ permMode: 'auto', ...a }).sandbox.filesystem;
  for (const v of vars(wt)) {
    assert.ok(deny.includes(`Edit(//${v.slice(1)}/.git)`), 'worktree .git Edit');
    assert.ok(deny.includes(`Edit(//${v.slice(1)}/.git/**)`), 'worktree .git/** Edit');
    assert.ok(fs.denyWrite.includes(join(v, '.git')), 'worktree .git denyWrite');
  }
  const none = denyRules({ ...a, commonDir: null });
  for (const v of vars(pp)) {
    assert.ok(none.includes(`Edit(//${v.slice(1)}/.git)`));
    assert.ok(none.includes(`Edit(//${v.slice(1)}/.git/**)`));
  }
});

test("the reviewer's deny list still covers the whole common dir", () => {
  const { pp, wt, common, data } = projectWithGit();
  const s = triageSettings({ cwd: wt, projectPath: pp, commonDir: common, dataDir: data });
  for (const v of vars(pp)) {
    assert.ok(s.permissions.deny.includes(`Edit(//${v.slice(1)}/.git)`));
    assert.ok(s.permissions.deny.includes(`Edit(//${v.slice(1)}/.git/**)`));
  }
  assert.ok(s.sandbox.filesystem.denyWrite.includes(common), 'common dir in denyWrite');
});
