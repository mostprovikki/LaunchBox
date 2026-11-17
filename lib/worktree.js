import { execFile } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';

// Git worktree lifecycle for scheduled work (M4a §4a.5).
//
// WHY: the contended resource that actually matters is not the beads database —
// it is the *working tree*. Two agents editing one checkout is a lost race no
// amount of task-level locking prevents. So scheduled work runs in its own
// worktree and the human keeps `main` mid-edit, untouched.
//
// The worktree root must live OUTSIDE the repo: the spike found that a worktree
// created inside the primary checkout shows up as `?? .worktrees/` in the
// human's `git status` — littering the very checkout we promised not to touch.
//
// Note what this does NOT protect: `bd close` appends to the git-tracked
// `.beads/interactions.jsonl`, and that follows the resolved beads dir, so it
// lands in the PRIMARY checkout even when the close runs from here. Measured;
// unavoidable; see §4a.6.

const GIT_TIMEOUT_MS = 30_000;

export class WorktreeError extends Error {
  constructor(message, { stderr = '', args = [] } = {}) {
    super(message);
    this.name = 'WorktreeError';
    this.stderr = stderr;
    this.args = args;
  }
}

const sanitise = (s, fallback) => String(s ?? '')
  .replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || fallback;

// FNV-1a, only ever used to disambiguate two ids that sanitise to the same
// string. Not security-relevant; short on purpose so the directory stays legible.
function digest(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).slice(0, 6);
}

// Per project, or per *bead* when a beadId is given (M4). Per-bead is what lets a
// burst run more than one of a project's beads at once: one worktree per project
// meant two of our own runs shared a checkout AND a branch and edited each
// other's files, so concurrency had to be clamped to 1.
//
// ⚠️ The bead level is joined with `--`, deliberately NOT a `/`. Two reasons, both
// found by thinking about what already exists on disk:
//   - Git refuses a branch `a/b` when branch `a` exists (ref directory/file
//     conflict), and installs from M4a already have per-project
//     `scheduler/<proj>-<id8>` branches — so nesting would fail on exactly the
//     repos that have been running longest.
//   - A nested *path* would put the bead's worktree inside the project's old
//     worktree, which then reports `?? sp-1/` in its own status — the same
//     littering the "root must live outside the repo" rule exists to prevent.
export function worktreeName(project, beadId = null) {
  const base = sanitise(project.name || 'project', 'project');
  // The id keeps two same-named projects apart; the name keeps the directory
  // legible to a human who stumbles on it.
  const dir = `${base}-${String(project.id).slice(0, 8)}`;
  if (beadId == null) return dir;
  const safe = sanitise(beadId, 'bead');
  // Sanitising can collapse two distinct ids onto one name (`sp/1` and `sp-1`),
  // and two beads sharing a worktree is the collision this whole change removes.
  // Equality is what matters here, not prefixes: `sp-1` and `sp-12` are already
  // different directories.
  return `${dir}--${safe === String(beadId) ? safe : `${safe}-${digest(String(beadId))}`}`;
}

export const branchFor = (project, beadId = null) => `scheduler/${worktreeName(project, beadId)}`;

export function createWorktrees({ execFileFn = execFile, timeoutMs = GIT_TIMEOUT_MS, log = console.log } = {}) {
  function git(cwd, args) {
    return new Promise((resolve, reject) => {
      execFileFn('git', args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        const out = stdout == null ? '' : String(stdout);
        const errOut = stderr == null ? '' : String(stderr);
        if (err) {
          if (typeof err.code === 'number') { resolve({ ok: false, exitCode: err.code, stdout: out, stderr: errOut }); return; }
          reject(new WorktreeError(`git failed (${err.code ?? err.message}): ${args.join(' ')}`, { stderr: errOut, args }));
          return;
        }
        resolve({ ok: true, exitCode: 0, stdout: out, stderr: errOut });
      });
    });
  }

  // `git worktree list --porcelain` is the only trustworthy answer to "does this
  // worktree exist?" — a bare directory check would be fooled by a leftover
  // folder whose registration git has already pruned.
  async function list(repoPath) {
    const res = await git(repoPath, ['worktree', 'list', '--porcelain']);
    if (!res.ok) throw new WorktreeError(`git worktree list failed: ${res.stderr.trim()}`, { stderr: res.stderr });
    return res.stdout.split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length).trim());
  }

  async function branchExists(repoPath, branch) {
    const res = await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return res.ok;
  }

  const lstatOrNull = (p) => fs.lstat(p).catch((err) => { if (err.code === 'ENOENT') return null; throw err; });

  // Gitignored assets (`.scheduler.json` `linkFromMain`) are absent from a fresh
  // worktree, so suites self-skip and report green. Link them from main — never
  // copy, and never write anything under main.
  //
  // ⚠️ A worktree-setup `ln` once replaced main's .venv with a self-link. Hence
  // lstat (never stat) on the source, and a re-lstat after linking.
  // A trailing `/*` (claude-scheduler-u9h) is for a dir ignored by content
  // (`dir/*` + `!dir/manifest.json`): the dir can't be linked whole, so expand
  // against MAIN's listing, every call, so reuse picks up files added since.
  // Tracked entries are skipped (they are checked out already); everything else
  // goes through the per-path checks below. Empty expansion = config mistake.
  async function expandGlobs(project, rels) {
    const out = [];
    for (const rel of rels) {
      if (!rel.endsWith('/*')) { out.push(rel); continue; }
      const dir = rel.slice(0, -2);
      const src = join(project.path, dir);
      const st = await lstatOrNull(src);
      if (!st) throw new WorktreeError(`linkFromMain: ${dir} is missing in main checkout: ${src}`);
      if (!st.isDirectory()) throw new WorktreeError(`linkFromMain: ${rel} — ${dir} in the main checkout is not a real directory: ${src}`);
      const ls = await git(project.path, ['ls-files', '-z', '--', `${dir}/`]);
      if (!ls.ok) throw new WorktreeError(`linkFromMain: git ls-files ${dir} failed: ${ls.stderr.trim()}`, { stderr: ls.stderr });
      const tracked = new Set(ls.stdout.split('\0').filter(Boolean).map((f) => f.slice(dir.length + 1).split('/')[0]));
      const names = (await fs.readdir(src)).sort();
      const skipped = names.filter((n) => tracked.has(n));
      const linked = names.filter((n) => !tracked.has(n));
      if (!linked.length) throw new WorktreeError(`linkFromMain: ${rel} matched nothing to link in the main checkout (tracked: ${skipped.join(', ') || 'none'})`);
      if (skipped.length) log(`linkFromMain: ${rel} skips tracked ${skipped.join(', ')}`);
      out.push(...linked.map((n) => `${dir}/${n}`));
    }
    return out;
  }

  async function checkSources(project, rels) {
    for (const rel of rels) {
      const src = join(project.path, rel);
      const st = await lstatOrNull(src);
      if (!st) throw new WorktreeError(`linkFromMain: ${rel} is missing in main checkout: ${src}`);
      if (st.isSymbolicLink()) throw new WorktreeError(`linkFromMain: ${rel} in the main checkout is itself a symlink: ${src}`);
    }
  }

  async function linkAssets(project, path, rels) {
    for (const rel of rels) {
      const src = join(project.path, rel);
      const dest = join(path, rel);
      const have = await lstatOrNull(dest);
      if (have) {
        if (have.isSymbolicLink() && await fs.readlink(dest) === src) continue; // ours, already there
        throw new WorktreeError(`linkFromMain: ${dest} already exists in the worktree and is not a link to ${src}`);
      }
      await fs.mkdir(dirname(dest), { recursive: true });
      await fs.symlink(src, dest);
      // Checked on the LINK, in the worktree: a dir-only pattern (`.venv/`)
      // ignores the real directory in main but not a symlink, and snapshot()'s
      // `add -A` would then commit the link.
      const ign = await git(path, ['check-ignore', '-q', '--', rel]);
      if (!ign.ok) {
        await fs.unlink(dest);
        throw new WorktreeError(`linkFromMain: ${rel} is not gitignored (as a symlink — a trailing-slash pattern like "${rel}/" does not match one), so a snapshot would commit the link`);
      }
      const after = await lstatOrNull(src);
      if (!after || after.isSymbolicLink() || !(after.isDirectory() || after.isFile())) {
        throw new WorktreeError(`linkFromMain: ${src} in the main checkout is no longer a real file or directory after linking`);
      }
    }
  }

  // A key git does not have exits 1: that is "unset" (null), not a failure.
  async function configValue(repoPath, key) {
    const res = await git(repoPath, ['config', '--get', key]);
    if (res.ok) return res.stdout.trim() || null;
    if (res.exitCode === 1) return null;
    throw new WorktreeError(`git config --get ${key} failed: ${res.stderr.trim()}`, { stderr: res.stderr });
  }

  // Where objects, refs and the worktree's admin dir live: for a linked
  // worktree, the primary's `.git`, which the run's sandbox must let git write.
  async function commonDir(path) {
    const res = await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (!res.ok) throw new WorktreeError(`could not find the git common dir of ${path}: ${res.stderr.trim()}`, { stderr: res.stderr });
    return res.stdout.trim();
  }

  // snapshot() runs outside the sandbox against a worktree whose `.git` file and
  // `<commonDir>/worktrees/<name>/commondir` an agent run could write. Verify
  // both still point inside the primary repo's real `worktrees/` dir before git
  // reads any config under the worktree.
  async function verifyWorktreeGitDir(project, path) {
    const dotGit = join(path, '.git');
    const st = await lstatOrNull(dotGit);
    if (!st || !st.isFile() || st.isSymbolicLink()) {
      throw new WorktreeError(`refusing snapshot of ${path}: .git is missing or not a regular file`);
    }
    const raw = await fs.readFile(dotGit, 'utf8');
    const m = raw.match(/^gitdir:\s*(.+)$/m);
    if (!m) {
      throw new WorktreeError(`refusing snapshot of ${path}: .git has no gitdir pointer`);
    }
    let realGitDir;
    try {
      realGitDir = await fs.realpath(resolve(path, m[1].trim()));
    } catch (err) {
      throw new WorktreeError(`refusing snapshot of ${path}: invalid gitdir (${err.message})`);
    }
    const realCommon = await fs.realpath(await commonDir(project.path));
    const worktreesPrefix = `${realCommon}${sep}worktrees${sep}`;
    if (!realGitDir.startsWith(worktreesPrefix) || realGitDir.length <= worktreesPrefix.length) {
      throw new WorktreeError(`refusing snapshot of ${path}: gitdir ${realGitDir} is outside ${worktreesPrefix}`);
    }
    const commondirPath = join(realGitDir, 'commondir');
    const cSt = await lstatOrNull(commondirPath);
    if (!cSt || !cSt.isFile() || cSt.isSymbolicLink()) {
      throw new WorktreeError(`refusing snapshot of ${path}: commondir is missing or not a regular file`);
    }
    const commondirRaw = await fs.readFile(commondirPath, 'utf8');
    let resolvedCommon;
    try {
      resolvedCommon = await fs.realpath(resolve(realGitDir, commondirRaw.trim()));
    } catch (err) {
      throw new WorktreeError(`refusing snapshot of ${path}: invalid commondir (${err.message})`);
    }
    if (resolvedCommon !== realCommon) {
      throw new WorktreeError(`refusing snapshot of ${path}: commondir ${resolvedCommon} does not match ${realCommon}`);
    }
  }

  const SNAPSHOT_GIT_CFG = ['-c', 'core.fsmonitor=', '-c', 'core.hooksPath=/dev/null'];

  return {
    list,
    branchExists,

    // The owner's identity as the daemon's own git config resolves it for this
    // repo (includeIf and all). A bead run gets only a copy of it
    // (lib/run-profile.js), because its GIT_CONFIG_GLOBAL is replaced.
    // `leakCheckEmail` is the address the trusted leak-check copy expects.
    async identity(project) {
      return {
        name: await configValue(project.path, 'user.name'),
        email: await configValue(project.path, 'user.email'),
        leakCheckEmail: await configValue(project.path, 'leak-check.email'),
      };
    },

    commonDir,

    // Idempotent: returns the existing worktree if it is already registered, so a
    // poll every 60s does not churn the disk.
    async ensure(project, { root, beadId = null, linkFromMain = [] }) {
      if (!root) throw new WorktreeError('worktreeRoot is not configured');
      const path = join(root, worktreeName(project, beadId));
      // Before the worktree add, so a bad source leaves nothing behind.
      linkFromMain = await expandGlobs(project, linkFromMain);
      await checkSources(project, linkFromMain);
      const existing = await list(project.path);
      // git lists realpaths; a root under a symlink (macOS /var, /tmp) would
      // never match literally (claude-scheduler-0ok). `path` stays the
      // configured form, so remove()/snapshot() keep computing the same one.
      const realRoot = await fs.realpath(root).catch(() => root);
      if (existing.includes(path) || existing.includes(join(realRoot, worktreeName(project, beadId)))) {
        await linkAssets(project, path, linkFromMain);
        return { path, created: false };
      }

      const branch = branchFor(project, beadId);
      // Reuse the branch across re-creations so the scheduler's history survives
      // a reaped worktree; only create it when it isn't there yet.
      const args = await branchExists(project.path, branch)
        ? ['worktree', 'add', path, branch]
        : ['worktree', 'add', '-b', branch, path];
      const res = await git(project.path, args);
      if (!res.ok) {
        throw new WorktreeError(`could not create worktree at ${path}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
          { stderr: res.stderr, args });
      }
      await linkAssets(project, path, linkFromMain);
      return { path, created: true };
    },

    // Snapshot. `remove --force` below discards whatever the agent left uncommitted,
    // and an agent that forgot to commit has still done work a human may want to
    // see. So: if the bead worktree is dirty, commit everything on the bead branch
    // as the scheduler, with a fixed-form message the review queue recognises as
    // "unreviewed leftovers", so it never reads as a deliberate deliverable.
    // `.beads/` is excluded: bead writes are the scheduler's, and a worktree's
    // `.beads/` is hollow anyway (see the beads doc).
    async snapshot(project, { root, beadId }) {
      const path = join(root, worktreeName(project, beadId));
      const dirSt = await lstatOrNull(path);
      if (dirSt !== null) {
        if (!dirSt.isDirectory() || dirSt.isSymbolicLink()) {
          throw new WorktreeError(`refusing snapshot of ${path}: worktree path is not a regular directory`);
        }
        await verifyWorktreeGitDir(project, path);
      }
      const st = await git(path, [...SNAPSHOT_GIT_CFG, 'status', '--porcelain']);
      if (!st.ok) throw new WorktreeError(`could not read status of ${path}: ${st.stderr.trim()}`, { stderr: st.stderr });
      if (!st.stdout.trim()) return { path, committed: false, sha: null };
      const add = await git(path, [...SNAPSHOT_GIT_CFG, 'add', '-A', '--', '.', ':(exclude).beads']);
      if (!add.ok) throw new WorktreeError(`could not stage leftovers in ${path}: ${add.stderr.trim()}`, { stderr: add.stderr });
      const msg = `wip(${beadId}): uncommitted work at run end`;
      const commit = await git(path, [
        ...SNAPSHOT_GIT_CFG,
        '-c', 'user.name=LaunchBox', '-c', 'user.email=launchbox@localhost',
        'commit', '--no-verify', '-q', '-m', msg,
      ]);
      if (!commit.ok) throw new WorktreeError(`could not snapshot ${path}: ${commit.stderr.trim()}`, { stderr: commit.stderr });
      const sha = await git(path, [...SNAPSHOT_GIT_CFG, 'rev-parse', '--short', 'HEAD']);
      // The commit above already landed on the bead branch — nothing is lost —
      // but a null sha here would let `committed: true` reach reap() with no way
      // to report the problem, so a reviewer relying on `meta.snapshotted` hits a
      // dead end. Throwing routes it through reap()'s existing catch, which
      // emits `snapshot-failed` with this reason.
      if (!sha.ok) throw new WorktreeError(`snapshot committed in ${path} but HEAD is unreadable: ${sha.stderr.trim()}`, { stderr: sha.stderr });
      return { path, committed: true, sha: sha.stdout.trim() };
    },

    // Reap. `--force` because the agent will have left edits behind and we are
    // deliberately discarding them; the branch is kept so nothing is truly lost.
    //
    // ⚠️ `beadId` must match whatever `ensure` was given. Both compute the path
    // independently, so a mismatch reaps a different directory — or, worse, none,
    // leaving a leak that looks like it was cleaned up.
    async remove(project, { root, beadId = null }) {
      const path = join(root, worktreeName(project, beadId));
      const res = await git(project.path, ['worktree', 'remove', '--force', path]);
      if (!res.ok && !/not a working tree|is not a valid/i.test(res.stderr)) {
        throw new WorktreeError(`could not remove worktree ${path}: ${res.stderr.trim()}`, { stderr: res.stderr });
      }
      return { path, removed: res.ok };
    },

    // Is the human's checkout clean? Used only for reporting — we never block on
    // it, because the worktree means we are not competing for their files anyway.
    async isDirty(repoPath) {
      const res = await git(repoPath, ['status', '--porcelain']);
      if (!res.ok) return null;
      return res.stdout.trim().length > 0;
    },
  };
}
