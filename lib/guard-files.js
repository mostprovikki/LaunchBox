// lib/guard-files.js — the self-editable guard (claude-scheduler-2g5).
//
// What a bead run may read, write and get merged is decided by ordinary code in this repo, and
// this repo's own beads are run under those limits. Without this file a bead could loosen them:
// not its own (a run is held by the daemon's loaded code), but every later run's, once its branch
// is merged and the daemon restarted.
//
//   The lock — a run cannot write a locked file (lib/run-profile.js), and LaunchBox does not merge
//              a branch that changes one (lib/branches.js, inside the merge itself).
//   The seal — the guard code's checksums, approved by the owner at the start and kept in the data
//              dir. When they differ, no bead or reviewer run starts (extensions/claude/index.js).
//              It also catches a merge by hand or an edit in an ordinary session. The approval is
//              part of the start: lib/live-check.js.
//
// Not covered: a program with the owner's own access can rewrite the seal. The seal makes a change
// loud; it cannot make it impossible.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataDir as defaultDataDir } from './paths.js';

const MARKER = 'lib/guard-files.js';
const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Code that sets or enforces a limit. Locked and sealed.
export const GUARD_CODE = Object.freeze([
  MARKER,
  'start.mjs',
  'lib/live-check.js',
  'lib/paths.js',
  'lib/startup-guard.js',
  'lib/node-version.js',
  'lib/run-profile.js',
  'lib/branches.js',
  'lib/worktree.js',
  'lib/approval.js',
  'lib/token.js',
  'lib/agents.js',
  'lib/run-lock.js',
  'lib/run-proxy.js',
  'lib/triage.js',
  'lib/triage-rules.js',
  'lib/triage-review.js',
  'extensions/claude/index.js',
  'helper/LaunchBox.swift',
  'install.sh',
]);

// What decides which program starts, before start.mjs can check anything. Locked only: a change
// here is shown by lib/live-check.js, and a new dependency should not stop the beads.
export const GUARD_START = Object.freeze(['package.json', '.npmrc', 'bin/launchbox.mjs', 'tools/write-plist.sh']);

// Tests that go red when a guard, or a call to one from server.js or lib/projects.js, is removed,
// and the program that runs them. Locked only: they change nothing in the running daemon.
export const GUARD_TESTS = Object.freeze([
  'tests/guard-files.test.js',
  'tests/guard-wiring.test.js',
  'tests/live-check.test.js',
  'tests/run-profile.test.js',
  'tests/branches.test.js',
  'tests/worktree.test.js',
  'tests/approval.test.js',
  'tests/approval-resend.test.js',
  'tests/token.test.js',
  'tests/extensions.test.js',
  'tests/agents.test.js',
  'tests/run-lock.test.js',
  'tools/lock-probe.mjs',
  'tests/triage-rules.test.js',
  'tests/triage-review.test.js',
  'tools/check-tmp-leaks.mjs',
]);

export const LOCKED = Object.freeze([...GUARD_CODE, ...GUARD_START, ...GUARD_TESTS]);

// The Mac's disk ignores letter case, so git can carry `LIB/Run-Profile.js` as a separate path that
// lands on the locked file at checkout. Up then down also folds the odd ones (the Kelvin sign is a k).
const fold = (p) => String(p).replace(/^(\.\/)+/, '').normalize('NFD').toUpperCase().toLowerCase();
const LOCKED_FOLDED = new Set(LOCKED.map(fold));
export const isLockedPath = (p) => LOCKED_FOLDED.has(fold(p));

// What LaunchBox loads or shows. A bead may change these (not the locked ones), but they are live
// only after the owner has read them: lib/live-check.js.
export const LIVE_DIRS = Object.freeze(['public', 'lib', 'extensions', 'bin', 'skills']);
export const LIVE_FILES = Object.freeze(['server.js', 'start.mjs', 'package.json', 'package-lock.json', '.npmrc', 'install.sh', 'uninstall.sh', 'helper/LaunchBox.swift', 'tools/write-plist.sh',
  'claude-sessions-dashboard/claude-sessions']); // not in this repo; run by lib/dashboard.js
const LIVE_FOLDED = new Set(LIVE_FILES.map(fold));
export const isLivePath = (p) => LIVE_FOLDED.has(fold(p)) || LIVE_DIRS.some((d) => fold(p).startsWith(`${d}/`));

// Only LaunchBox's own repo is locked: another project may have its own lib/token.js. Told by this
// file being in the checkout, which no run can write.
export const locksRepo = (projectPath) => existsSync(join(projectPath, MARKER));
export const LOCK_MARKER = MARKER;

// ---------------------------------------------------------------- the seal

const sealPath = (dir) => join(dir, 'guard-seal.json');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

function checksums(root) {
  const out = {};
  for (const f of GUARD_CODE) {
    try { out[f] = sha256(readFileSync(join(root, f))); } catch { out[f] = null; }
  }
  return out;
}

function readSeal(dir) {
  try {
    const seal = JSON.parse(readFileSync(sealPath(dir), 'utf8'));
    return seal?.files && typeof seal.files === 'object' && typeof seal.approvedAt === 'string' ? seal : null;
  } catch {
    return null;
  }
}

/** `digest` names exactly what is on disk now, so an approval covers what the owner was shown. */
export function guardStatus({ root = ROOT, dataDir = defaultDataDir() } = {}) {
  const now = checksums(root);
  const seal = readSeal(dataDir);
  const changed = seal ? GUARD_CODE.filter((f) => now[f] === null || now[f] !== seal.files[f]) : [];
  return {
    ok: Boolean(seal) && changed.length === 0,
    approvedAt: seal?.approvedAt ?? null,
    changed,
    digest: sha256(JSON.stringify(now)),
  };
}

/** Why no bead run may start, in words, or null. */
export function guardProblem(at) {
  const s = guardStatus(at);
  if (s.ok) return null;
  return s.approvedAt === null
    ? "LaunchBox's own limits have never been approved; restart LaunchBox in a terminal to approve them"
    : `LaunchBox's own limits changed since you approved them (${s.changed.join(', ')}); restart LaunchBox in a terminal to read and approve them`;
}

/** Call only after the owner has approved. Refuses when the files are not the ones that were shown. */
export function approveGuards(digest, { root = ROOT, dataDir = defaultDataDir() } = {}) {
  const files = checksums(root);
  if (sha256(JSON.stringify(files)) !== digest) {
    throw Object.assign(new Error('the files changed again while you were approving; look again'), { code: 'guards-changed' });
  }
  const tmp = `${sealPath(dataDir)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ approvedAt: new Date().toISOString(), files }, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, sealPath(dataDir));
  return guardStatus({ root, dataDir });
}
