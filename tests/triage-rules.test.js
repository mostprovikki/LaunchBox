// tests/triage-rules.test.js — the ten fixed merge-triage rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tmpData } from './helpers.js';
import { openDb, createProject, createJob, insertRun, updateRun } from '../lib/db.js';
import { createBranches } from '../lib/branches.js';
import {
  evaluateRules, matchesAlways, addsLeakAllow, gateFiles, noteVerdict, verdictSince, gatherSignals, RULES,
} from '../lib/triage-rules.js';

const TIP = 'a'.repeat(40);
const settings = (over = {}) => ({ mode: 'shadow', onSince: '2026-12-01T00:00:00.000Z', alwaysReview: [], maxFiles: null, maxLines: null, ...over });
const sig = (over = {}) => ({
  mode: 'shadow', gatesDeclared: true, verdict: 'passed', tipSha: TIP, tipSubject: 'feat: x (sp-1)', behind: 0,
  sensitive: [], changed: ['lib/x.js'], gateFiles: [], refTampered: false, leak: { ok: true, reason: null }, leakAllow: false,
  numstat: [{ path: 'lib/x.js', added: 5, deleted: 1, binary: false }], diffBytes: 400,
  run: { beadOutcome: 'closed', finishedAt: '2026-12-02T00:00:00.000Z', endTip: TIP }, onSince: '2026-12-01T00:00:00.000Z',
  ...over,
});
const rowsFor = (paths, over = {}) => paths.map((path) => ({ path, added: 1, deleted: 0, binary: false, ...over }));
const withRows = (rows, extra = {}) => sig({ numstat: rows, changed: rows.map((r) => r.path), ...extra });
const failing = (signals, set = settings()) => evaluateRules(signals, set).results.filter((r) => !r.ok).map((r) => r.n);
const rule = (signals, n, set = settings()) => evaluateRules(signals, set).results[n - 1];

test('all ten rules are reported, pass or fail', () => {
  const ok = evaluateRules(sig(), settings());
  assert.equal(ok.pass, true);
  assert.deepEqual(ok.results.map((r) => r.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(ok.results.map((r) => r.id), RULES.map((r) => r.id));
  const bad = evaluateRules(sig({ mode: 'off', verdict: 'failed', behind: 2, refTampered: true }), settings());
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.results.map((r) => r.n), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(bad.results.filter((r) => !r.ok).map((r) => r.n), [1, 2, 4, 8]);
});

test('rule 1: off is not eligible', () => {
  const r = evaluateRules(sig({ mode: 'off' }), settings());
  assert.equal(r.results[0].ok, false);
  assert.equal(r.eligible, false);
  assert.equal(evaluateRules(sig({ mode: 'live' }), settings()).eligible, true);
});

test('rule 2: passed holds; failed, a missing verdict, and "no gates" with gates declared each fail', () => {
  assert.equal(rule(sig(), 2).ok, true);
  for (const verdict of ['failed', null, 'none']) assert.equal(rule(sig({ verdict }), 2).ok, false, String(verdict));
  assert.equal(evaluateRules(sig({ verdict: 'none' }), settings()).capQuick, false);
});

test('rule 2: no gates declared and a "no gates" note holds, with capQuick', () => {
  const r = evaluateRules(sig({ gatesDeclared: false, verdict: 'none' }), settings());
  assert.equal(r.results[1].ok, true);
  assert.equal(r.capQuick, true);
  assert.equal(rule(sig({ gatesDeclared: false, verdict: null }), 2).ok, false);
  assert.equal(rule(sig({ gatesDeclared: false, verdict: 'failed' }), 2).ok, false);
});

test('rule 3: a wip snapshot tip fails', () => {
  assert.deepEqual(failing(sig({ tipSubject: 'wip(x-1): uncommitted work at run end' })), [3]);
});

test('rule 4: one commit behind fails', () => {
  assert.deepEqual(failing(sig({ behind: 1 })), [4]);
});

test('rule 5: a sensitive path fails and is named in the reason', () => {
  const r = rule(sig({ sensitive: ['.env'] }), 5);
  assert.equal(r.ok, false);
  assert.match(r.reason, /\.env/);
  const viaChanged = rule(withRows(rowsFor(['.github/workflows/ci.yml'])), 5);
  assert.equal(viaChanged.ok, false, 'a sensitive path in changed alone fails');
  assert.match(viaChanged.reason, /\.github\/workflows\/ci\.yml/);
});

test('a branch that changes CLAUDE.md or AGENTS.md goes to full review', () => {
  for (const p of ['CLAUDE.md', 'AGENTS.md', 'docs/AGENTS.md', 'GEMINI.md', '.agents/x.md']) {
    const r = rule(withRows(rowsFor([p])), 5);
    assert.equal(r.ok, false, p);
    assert.match(r.reason, new RegExp(p.replace(/\./g, '\\.')));
  }
  assert.equal(rule(withRows(rowsFor(['docs/claude-notes.md'])), 5).ok, true);
});

test('a branch that changes a gitleaks ignore file goes to full review', () => {
  for (const p of ['.gitleaksignore', 'sub/.gitleaksignore', '.gitleaks.toml', 'gitleaks.toml', 'cfg/gitleaks.toml', 'CLAUDE.local.md', 'docs/CLAUDE.local.md']) {
    const r = rule(withRows(rowsFor([p])), 5);
    assert.equal(r.ok, false, p);
    assert.ok(r.reason.includes(p), p);
  }
  assert.equal(rule(withRows(rowsFor(['docs/gitleaks-notes.md', 'lib/gitleaksignore.js'])), 5).ok, true);
});

test('a diff that adds a gitleaks:allow marker fails rule 8', () => {
  const r = rule(sig({ leakAllow: true }), 8);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'the diff adds a gitleaks:allow marker');
  assert.equal(rule(sig({ leakAllow: false }), 8).ok, true);
  const missing = sig(); delete missing.leakAllow;
  assert.equal(rule(missing, 8).ok, false);
  assert.equal(rule(missing, 8).reason, 'the diff could not be read');
});

test('an added line that starts with ++ is still scanned for gitleaks:allow', () => {
  const hdr = '--- a/k.txt\n+++ b/k.txt\n@@ -1 +1,2 @@\n';
  assert.equal(addsLeakAllow(hdr + '+++ x # gitleaks:allow\n'), true, 'content starting with ++ after the hunk header');
  assert.equal(addsLeakAllow(hdr + ' gitleaks:allow\n-gitleaks:allow'), false, 'context and removed lines are not added lines');
  assert.equal(addsLeakAllow(hdr + '+++gitleaks:allow'), true);
  assert.equal(addsLeakAllow('--- /dev/null\n+++ b/gitleaks:allow.txt\n@@ -0,0 +1 @@\n+fine\n'), false, 'a file NAME in the header does not count');
  assert.equal(addsLeakAllow('--- a/x\n+++ b/x\n+ok # Gitleaks:Allow\n'), true);
  assert.equal(addsLeakAllow('-gitleaks:allow\n+nothing'), false);
});

test('a branch that only adds tests passes rule 6', () => {
  for (const p of ['tests/a.test.js', 'test/x.js', 'src/__tests__/y.js', 'lib/z.spec.ts']) {
    assert.equal(rule(withRows([{ path: p, added: 10, deleted: 0, binary: false }]), 6).ok, true, p);
  }
  assert.equal(rule(withRows([{ path: 'src/testing-utils.js', added: 1, deleted: 3, binary: false }]), 6).ok, true);
});

test('a branch that changes or removes one test line fails rule 6', () => {
  for (const p of ['tests/a.test.js', 'test/x.js', 'src/__tests__/y.js', 'lib/z.spec.ts']) {
    const s = withRows([{ path: p, added: 1, deleted: 1, binary: false }]);
    assert.deepEqual(failing(s), [6], p);
    assert.match(rule(s, 6).reason, new RegExp(p.replace(/\./g, '\\.')));
  }
  assert.equal(rule(withRows([{ path: 'tests/img.png', added: 0, deleted: 0, binary: true }]), 6).ok, false);
});

test('a test file that changes without adding a line fails rule 6', () => {
  const s = withRows([{ path: 'tests/a.test.js', added: 0, deleted: 0, binary: false }]);
  assert.equal(rule(s, 6).ok, false);
  assert.match(rule(s, 6).reason, /tests\/a\.test\.js/);
});

test('signals that cannot be read fail closed', () => {
  const cases = [
    [{ numstat: undefined }, [5, 6, 7, 9]],
    [{ changed: undefined }, [5, 6, 7, 9]],
    [{ diffBytes: undefined }, [9]],
  ];
  for (const [over, ns] of cases) {
    const r = evaluateRules(sig(over), settings());
    assert.equal(r.results.length, 10);
    assert.deepEqual(r.results.filter((x) => !x.ok).map((x) => x.n), ns, JSON.stringify(over));
    assert.equal(r.pass, false);
    if (!('diffBytes' in over)) for (const n of ns) assert.equal(r.results[n - 1].reason, 'the diff could not be read');
  }
});

test('rule 6: any change to gate configuration fails, even one that only adds lines', () => {
  const lock = withRows([{ path: 'package-lock.json', added: 4, deleted: 0, binary: false }]);
  assert.equal(rule(lock, 6).ok, false);
  const gf = withRows([{ path: 'scripts/mutants.mjs', added: 4, deleted: 0, binary: false }], { gateFiles: ['scripts/mutants.mjs'] });
  assert.equal(rule(gf, 6).ok, false);
  assert.match(rule(gf, 6).reason, /scripts\/mutants\.mjs/);
  assert.equal(rule(withRows([{ path: 'scripts/mutants.mjs', added: 4, deleted: 0, binary: false }]), 6).ok, true, 'not a gate file unless listed');
});

test('rule 7: a path matching an always-review glob fails', () => {
  const s = withRows(rowsFor(['lib/approval.js']));
  assert.equal(rule(s, 7, settings({ alwaysReview: ['lib/approval*.js'] })).ok, false);
  assert.equal(rule(s, 7, settings({ alwaysReview: ['lib/other*.js'] })).ok, true);
  assert.equal(rule(s, 7, settings()).ok, true);
  assert.equal(rule(s, 7, settings({ alwaysReview: ['lib'] })).ok, false, 'a bare folder name');
  assert.equal(rule(s, 7, settings({ alwaysReview: ['approval.js'] })).ok, false, 'a bare file name at any depth');
  assert.equal(rule(s, 7, settings({ alwaysReview: ['./lib/'] })).ok, false, 'leading ./ and trailing /');
});

test('an always-review name without a slash matches that file or folder at any depth, dotfiles included', () => {
  assert.equal(matchesAlways('db/schema.sql', 'db'), true);
  assert.equal(matchesAlways('src/db/schema.sql', 'db'), true);
  assert.equal(matchesAlways('lib/approval.js', 'approval.js'), true);
  assert.equal(matchesAlways('a/b/approval.js', 'approval.js'), true);
  assert.equal(matchesAlways('db/migrations/001.sql', '*.sql'), true);
  assert.equal(matchesAlways('x.sql', '*.sql'), true);
  assert.equal(matchesAlways('config/.env.production', '.env.*'), true);
  assert.equal(matchesAlways('config/.env.production', 'config'), true);
  assert.equal(matchesAlways('a/b/secre1.txt', 'secre?.txt'), true);
  assert.equal(matchesAlways('dbx/schema.sql', 'db'), false, 'a name is not a prefix match');
  assert.equal(matchesAlways('db/001.sql.bak', '*.sql'), false);
  assert.equal(matchesAlways('lib/x.js', 'y.js'), false);
});

test('an always-review path is matched from the repo root and covers everything under it', () => {
  assert.equal(matchesAlways('lib/auth/x.js', 'lib/auth'), true);
  assert.equal(matchesAlways('lib/auth/x.js', './lib/auth/'), true);
  assert.equal(matchesAlways('lib/auth/x.js', 'lib/auth/x.js'), true);
  assert.equal(matchesAlways('src/lib/auth/x.js', 'lib/auth'), false, 'not from the root');
  assert.equal(matchesAlways('lib/a.js', 'lib/*'), true);
  assert.equal(matchesAlways('lib/sub/a.js', 'lib/*'), true, 'through the folder lib/sub');
  assert.equal(matchesAlways('lib/sub/deep/a.js', 'lib/**'), true);
  assert.equal(matchesAlways('config/.env.production', 'config/**'), true);
  assert.equal(matchesAlways('lib/ab.js', 'lib/a?.js'), true);
  assert.equal(matchesAlways('lib/a/b', 'lib/a?b'), false, '? is never a slash');
  assert.equal(matchesAlways('lib/a+b.js', 'lib/a+b.js'), true, 'other characters are literal');
  assert.equal(matchesAlways('lib/aab.js', 'lib/a+b*.js'), false);
  assert.equal(matchesAlways('lib/axb', 'lib/a.*'), false, 'a dot is a dot');
  assert.equal(matchesAlways('lib/x.js', 'lib/y.js'), false);
});

test('**/ matches zero or more folders', () => {
  assert.equal(matchesAlways('lib/a.sql', 'lib/**/*.sql'), true);
  assert.equal(matchesAlways('lib/x/y/b.sql', 'lib/**/*.sql'), true);
  assert.equal(matchesAlways('lib/x/b.txt', 'lib/**/*.sql'), false);
  assert.equal(matchesAlways('a.sql', '**/a.sql'), true);
  assert.equal(matchesAlways('x/y/a.sql', '**/a.sql'), true);
  assert.equal(matchesAlways('lib/foo-bar.js', 'lib/foo**.js'), true, 'any other ** is any run of characters');
});

test('always-review patterns ignore letter case', () => {
  assert.equal(matchesAlways('Lib/Approval.JS', 'lib/approval.js'), true);
  assert.equal(matchesAlways('db/Schema.SQL', 'DB/**'), true);
  assert.equal(matchesAlways('a/B.sql', '*.SQL'), true);
  assert.equal(matchesAlways('SRC/DB/x.sql', 'db'), true);
});

test('rule 8: a tampered ref fails; a refused leak check fails', () => {
  assert.equal(rule(sig({ refTampered: true }), 8).ok, false);
  const r = rule(sig({ leak: { ok: false, reason: 'a secret in b.txt' } }), 8);
  assert.equal(r.ok, false);
  assert.match(r.reason, /a secret in b\.txt/);
});

test('rule 9: 16 files, 301 lines, one binary file, or 64 KiB plus one byte of diff each fail', () => {
  const many = withRows(rowsFor(Array.from({ length: 16 }, (_, i) => `lib/f${i}.js`)));
  assert.equal(rule(many, 9).ok, false);
  assert.equal(rule(many, 9, settings({ maxFiles: 20 })).ok, true);
  assert.equal(rule(withRows([{ path: 'lib/x.js', added: 300, deleted: 1, binary: false }]), 9).ok, false);
  assert.equal(rule(withRows([{ path: 'lib/x.js', added: 300, deleted: 0, binary: false }]), 9).ok, true);
  assert.equal(rule(withRows([{ path: 'lib/x.png', added: 0, deleted: 0, binary: true }]), 9).ok, false);
  assert.equal(rule(sig({ diffBytes: 64 * 1024 + 1 }), 9).ok, false);
  assert.equal(rule(sig({ diffBytes: 64 * 1024 }), 9).ok, true);
});

test('rule 10: a handed-back or stranded latest run is not eligible; a run closed before onSince is not eligible; a run closed exactly at onSince is eligible', () => {
  const run = (over) => ({ beadOutcome: 'closed', finishedAt: '2026-12-02T00:00:00.000Z', endTip: TIP, ...over });
  for (const beadOutcome of ['handed-back', 'stranded', null]) {
    const r = evaluateRules(sig({ run: run({ beadOutcome }) }), settings());
    assert.equal(r.eligible, false, String(beadOutcome));
  }
  assert.equal(evaluateRules(sig({ run: null }), settings()).eligible, false);
  assert.equal(evaluateRules(sig({ run: run({ finishedAt: '2026-11-30T23:59:59.000Z' }) }), settings()).eligible, false);
  assert.equal(evaluateRules(sig({ run: run({ finishedAt: '2026-12-01T00:00:00.000Z' }) }), settings()).eligible, true);
  assert.equal(evaluateRules(sig({ onSince: null }), settings()).eligible, false);
});

test('a tip that moved after the closing run is not eligible', () => {
  for (const endTip of ['b'.repeat(40), null, '']) {
    const r = evaluateRules(sig({ run: { beadOutcome: 'closed', finishedAt: '2026-12-02T00:00:00.000Z', endTip } }), settings());
    assert.equal(r.eligible, false, String(endTip));
    assert.equal(r.pass, false);
  }
});

test('a closed run that wrote no verdict does not inherit an earlier one', () => {
  const before = 'run: gates passed — branch scheduler/x--sp-1\n';
  assert.equal(verdictSince(before, before.length), null);
  assert.equal(verdictSince(before + 'run: gates failed — branch y\n', before.length), 'failed');
  assert.equal(verdictSince(before + 'run: gates passed — branch y\n', before.length), 'passed');
  assert.equal(verdictSince(before, undefined), null);
  assert.equal(verdictSince(before, -1), null);
  assert.equal(verdictSince(before, 1.5), null);
  assert.equal(verdictSince(before, before.length + 5), null);
  assert.equal(verdictSince(null, 0), null);
  assert.equal(verdictSince('run: no gates\n', 0), 'none');
});

test('gateFiles finds the gate\'s own tracked files and the npm script\'s files', () => {
  const tracked = new Set(['scripts/mutants.mjs', 'package.json', 'Makefile', 'tests/a.test.js']);
  const packageJson = { scripts: { test: 'node --test tests/*.test.js && node scripts/mutants.mjs' } };
  assert.deepEqual(gateFiles('npm test', { tracked, packageJson }), ['scripts/mutants.mjs']);
  assert.deepEqual(gateFiles('npm run test', { tracked, packageJson }), ['scripts/mutants.mjs']);
  assert.deepEqual(gateFiles('./scripts/mutants.mjs && echo hi', { tracked, packageJson: null }), ['scripts/mutants.mjs']);
  assert.deepEqual(gateFiles('make check', { tracked, packageJson: null }), ['Makefile']);
  assert.deepEqual(gateFiles(null, { tracked, packageJson }), []);
  assert.deepEqual(gateFiles('node "scripts/mutants.mjs"', { tracked, packageJson: null }), ['scripts/mutants.mjs']);
});

test('noteVerdict reads the last verdict line', () => {
  const n = 'run: gates passed — branch a\nrun: gates failed — branch b\n';
  assert.equal(noteVerdict(n).gates, 'failed');
  assert.equal(noteVerdict('prose only').gates, null);
  assert.equal(noteVerdict(null).first, null);
});

// ---- gatherSignals, against a real git repo and a real database ----
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
function repo(branch = 'main') {
  const dir = mkdtempSync(join(tmpdir(), 'cs-triage-'));
  g(dir, 'init', '-q', '-b', branch);
  writeFileSync(join(dir, 'a.txt'), 'a\n'); g(dir, 'add', 'a.txt'); g(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
function branchWithCommit(dir, name, file, msg, base = 'main') {
  g(dir, 'checkout', '-q', '-b', name);
  writeFileSync(join(dir, file), `${msg}\n`); g(dir, 'add', file); g(dir, 'commit', '-q', '-m', msg);
  g(dir, 'checkout', '-q', base);
}

test('gatherSignals refuses a branch that moves while it is read', async () => {
  const data = tmpData();
  const dir = repo();
  const db = openDb(join(data, 'test.db'));
  try {
    const branch = 'scheduler/demo-abcdef12--sp-1';
    branchWithCommit(dir, branch, 'lib-b.txt', 'feat: b (sp-1)');
    const project = createProject(db, { name: 'demo', path: dir, state: 'active', config: {} });
    const real = createBranches();
    let calls = 0;
    const moving = { ...real, tipOf: async (...a) => (++calls === 1 ? real.tipOf(...a) : 'c'.repeat(40)) };
    await assert.rejects(gatherSignals({
      db, project, branch, beads: { get: async () => ({ notes: '' }) }, branches: moving, settings: settings(),
    }), (e) => e.code === 'moved');
    assert.equal(calls, 2);
  } finally { db.close?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('gatherSignals reports an added gitleaks:allow line', async () => {
  const data = tmpData();
  const dir = repo();
  const db = openDb(join(data, 'test.db'));
  try {
    const project = createProject(db, { name: 'demo', path: dir, state: 'active', config: {} });
    const go = (branch) => gatherSignals({
      db, project, branch, beads: { get: async () => ({ notes: '' }) }, branches: createBranches(), settings: settings(),
    });
    const marked = 'scheduler/demo-abcdef12--sp-1';
    g(dir, 'checkout', '-q', '-b', marked);
    writeFileSync(join(dir, 'k.txt'), 'token = example # GITLEAKS:ALLOW\n'); g(dir, 'add', 'k.txt'); g(dir, 'commit', '-q', '-m', 'feat: k (sp-1)');
    g(dir, 'checkout', '-q', 'main');
    const plain = 'scheduler/demo-abcdef12--sp-2';
    branchWithCommit(dir, plain, 'p.txt', 'feat: p (sp-2)');
    assert.equal((await go(marked)).signals.leakAllow, true);
    assert.equal((await go(plain)).signals.leakAllow, false);
  } finally { db.close?.(); rmSync(dir, { recursive: true, force: true }); }
});

test('gatherSignals reads a real branch, its closing run and the launch notes', async () => {
  const data = tmpData();
  const dir = repo();
  const db = openDb(join(data, 'test.db'));
  try {
    const branch = 'scheduler/demo-abcdef12--sp-1';
    branchWithCommit(dir, branch, 'lib-b.txt', 'feat: b (sp-1)');
    const tip = g(dir, 'rev-parse', branch).trim();
    const project = createProject(db, { name: 'demo', path: dir, state: 'active', config: { gates: 'npm test' } });
    const before = 'run: gates failed — branch scheduler/demo-abcdef12--sp-1\n';
    const job = createJob(db, {
      name: 'demo: sp-1', type: 'claude', params: { prompt: 'x', _projectId: project.id, _beadId: 'sp-1', _beadSpec: { notesLen: before.length } },
      schedule: { type: 'once', at: new Date().toISOString() }, enabled: false, cwd: tmpdir(),
    });
    const run = insertRun(db, { jobId: job.id, status: 'success', trigger: 'manual' });
    updateRun(db, run.id, { status: 'success', finishedAt: '2026-12-02T00:00:00.000Z', beadOutcome: 'closed', meta: JSON.stringify({ endTip: tip }) });
    const set = settings();
    const go = (notes) => gatherSignals({
      db, project, branch, beads: { get: async () => ({ notes }) }, branches: createBranches(), settings: set, hooksDir: undefined,
    });

    const ok = await go(before + 'run: gates passed — branch scheduler/demo-abcdef12--sp-1\n');
    assert.equal(ok.tipSha, tip);
    assert.equal(ok.beadId, 'sp-1');
    assert.equal(ok.beadRunId, run.id);
    assert.equal(ok.signals.verdict, 'passed');
    assert.equal(ok.signals.behind, 0);
    assert.deepEqual(ok.signals.changed, ['lib-b.txt']);
    assert.equal(ok.signals.run.endTip, tip);
    assert.equal(ok.signals.diffBytes, Buffer.byteLength(ok.diff));
    assert.equal(evaluateRules(ok.signals, set).pass, true, JSON.stringify(evaluateRules(ok.signals, set).results.filter((r) => !r.ok)));

    const stale = await go(before);
    assert.equal(stale.signals.verdict, null);
    assert.equal(evaluateRules(stale.signals, set).results[1].ok, false);

    await assert.rejects(gatherSignals({ db, project, branch: 'scheduler/nope--sp-9', beads: { get: async () => null }, branches: createBranches(), settings: set }), (e) => e.code === 'unknown-branch');
  } finally { db.close?.(); rmSync(dir, { recursive: true, force: true }); }
});
