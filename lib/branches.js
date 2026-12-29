// lib/branches.js — the review queue's git half. Lists the scheduler's bead branches that
// main has not absorbed, fast-forwards one into main, deletes one. Every mutation refuses
// rather than leaving partial state: a dirty primary checkout and a non-fast-forward both
// stop before git moves anything (validate → authorize → write, CLAUDE.md).
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isLivePath, isLockedPath, LOCK_MARKER } from './guard-files.js';

export class BranchError extends Error {
  constructor(message, { code = 'git', stderr = '' } = {}) {
    super(message); this.name = 'BranchError'; this.code = code; this.stderr = stderr;
  }
}

// Prepended to every git call that touches a branch's own files: a branch must never get its
// hooks or fsmonitor program run by the daemon.
export const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor='];

const PREFIX = 'scheduler/';
// bd writes its log, a tracked file, on almost every command. An unstaged edit of that one file,
// and nothing else, does not stop a merge of a branch that leaves it alone: git keeps the edit.
const BEADS_LOG = '.beads/interactions.jsonl';
const BEADS_LOG_EDITED = ` M ${BEADS_LOG}\0`;
export const SNAPSHOT_RE = /^wip\([^)]+\): uncommitted work at run end/;
export const SENSITIVE_PATH_RE = /^(\.beads\/hooks\/|\.github\/|\.claude\/|\.codex\/|\.githooks\/|\.husky\/)|(^|\/)(\.mcp\.json|\.scheduler\.json|\.gitattributes|\.gitmodules|package\.json|\.npmrc|\.envrc)$/i;

/** The bead id is the segment after the LAST `--` (lib/worktree.js worktreeName). */
export function parseBeadId(branch) {
  const name = branch.startsWith(PREFIX) ? branch.slice(PREFIX.length) : null;
  if (!name) return null;
  const i = name.lastIndexOf('--');
  return i === -1 ? null : name.slice(i + 2) || null;
}

/** Pure diff of two refSnapshot() objects, ignoring refs in allowedRefs. */
export function unexpectedRefMoves(before, after, { allowedRefs = [] } = {}) {
  if (!before || !after) return [];
  const allowed = new Set(allowedRefs);
  const moved = [];
  if (before.baseSha !== after.baseSha) {
    moved.push(`refs/heads/${before.baseBranch}`);
  }
  const allRefs = new Set([
    ...Object.keys(before.refs ?? {}),
    ...Object.keys(after.refs ?? {}),
  ]);
  for (const ref of allRefs) {
    if (allowed.has(ref)) continue;
    if (before.refs?.[ref] !== after.refs?.[ref]) {
      moved.push(ref);
    }
  }
  return moved;
}

export function createBranches({ execFileFn = execFile, timeoutMs = 20_000 } = {}) {
  function git(cwd, args) {
    return new Promise((resolve) => {
      execFileFn('git', args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, exitCode: err?.code ?? 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      });
    });
  }
  const must = async (cwd, args, what) => {
    const r = await git(cwd, args);
    if (!r.ok) throw new BranchError(`${what}: ${r.stderr.trim() || `git exited ${r.exitCode}`}`, { stderr: r.stderr });
    return r.stdout;
  };

  async function exists(repoPath, branch) {
    return (await git(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])).ok;
  }

  // Resolved once per repoPath and cached: origin's advertised default first (symbolic-ref
  // refs/remotes/origin/HEAD), falling back to the primary checkout's current branch. A failed
  // resolution is not cached, so a later call (HEAD re-attached, remote re-added) can retry.
  const defaultBranchCache = new Map();
  function defaultBranch(repoPath) {
    if (defaultBranchCache.has(repoPath)) return defaultBranchCache.get(repoPath);
    const promise = (async () => {
      const sym = await git(repoPath, ['symbolic-ref', 'refs/remotes/origin/HEAD']);
      if (sym.ok) {
        const m = sym.stdout.trim().match(/^refs\/remotes\/origin\/(.+)$/);
        if (m && m[1]) return m[1];
      }
      const head = await git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const branch = head.stdout.trim();
      if (head.ok && branch && branch !== 'HEAD') return branch;
      throw new BranchError(
        `could not resolve ${repoPath}'s default branch (no origin/HEAD, and the primary checkout is not on a branch)`,
        { code: 'no-default' },
      );
    })();
    defaultBranchCache.set(repoPath, promise);
    promise.catch(() => defaultBranchCache.delete(repoPath));
    return promise;
  }

  async function aheadBehind(repoPath, branch) {
    const base = await defaultBranch(repoPath);
    const out = await must(repoPath, [...NO_HOOKS, 'rev-list', '--left-right', '--count', `${base}...${branch}`], 'could not count commits');
    const [behind, ahead] = out.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  async function hookTargets(repoPath, base) {
    const hookListOut = await must(repoPath, ['ls-tree', '-r', '--name-only', base, '.beads/hooks'], 'could not list hooks');
    const hookFiles = hookListOut.split('\n').map((s) => s.trim()).filter(Boolean);
    if (hookFiles.length === 0) return [];
    const trackedOut = await must(repoPath, ['ls-tree', '-r', '--name-only', base], 'could not list tracked files');
    const tracked = new Set(trackedOut.split('\n').map((s) => s.trim()).filter(Boolean));
    const targets = new Set();
    for (const hookFile of hookFiles) {
      const content = await must(repoPath, ['show', `${base}:${hookFile}`], `could not read ${hookFile}`);
      for (const raw of content.match(/[A-Za-z0-9_./-]+/g) ?? []) {
        const tok = raw.replace(/^(\.\/|\/)+/, '');
        if (tracked.has(tok)) targets.add(tok);
      }
    }
    return [...targets];
  }

  async function changedPaths(repoPath, base, branch) {
    const out = await must(repoPath, [...NO_HOOKS, 'diff', '--name-only', '--no-renames', '-z', `${base}...${branch}`], 'could not diff branch');
    return out.split('\0').filter(Boolean);
  }

  // LaunchBox's own limits, when this is LaunchBox's repo (lib/guard-files.js). Asked of the
  // default branch, so a branch cannot unlock itself by deleting the file that marks the repo.
  const lockedAmong = (repoPath, base, changed) => ownAmong(repoPath, base, changed, isLockedPath);

  async function ownAmong(repoPath, base, changed, isOwn) {
    const hits = changed.filter(isOwn);
    if (hits.length === 0) return [];
    const marked = await must(repoPath, [...NO_HOOKS, 'ls-tree', '--name-only', base, LOCK_MARKER], 'could not list files');
    return marked.trim() ? hits : [];
  }

  return {
    // One git call: every local branch name and the sha it points at, as one string. Any branch
    // created, deleted or moved (the default branch included, which ahead/behind counts against)
    // changes it; a ref that did not move cannot change a listing's rows. Null when git fails.
    async refsSignature(repoPath) {
      const r = await git(repoPath, [...NO_HOOKS, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads']);
      return r.ok ? r.stdout : null;
    },

    async list(repoPath) {
      const base = await defaultBranch(repoPath);
      const out = await must(repoPath, [...NO_HOOKS, 'for-each-ref', '--format=%(refname:short)', `refs/heads/${PREFIX}`], 'could not list branches');
      const rows = [];
      for (const branch of out.split('\n').map((s) => s.trim()).filter(Boolean)) {
        const { ahead, behind } = await aheadBehind(repoPath, branch);
        if (ahead === 0) continue; // the default branch already has everything on it
        const tip = await must(repoPath, [...NO_HOOKS, 'log', '-1', '--format=%h%x00%s', branch], 'could not read tip');
        const [tipSha, tipSubject] = tip.trim().split('\0');
        const shortstat = (await must(repoPath, [...NO_HOOKS, 'diff', '--shortstat', '--no-ext-diff', '--no-textconv', `${base}...${branch}`], 'could not diff')).trim();
        // LaunchBox's own pages and code: what the owner sees next is changed by this branch.
        const live = await ownAmong(repoPath, base, await changedPaths(repoPath, base, branch), isLivePath);
        rows.push({ branch, beadId: parseBeadId(branch), ahead, behind, shortstat, tipSha, tipSubject, snapshotTip: SNAPSHOT_RE.test(tipSubject), live });
      }
      return rows;
    },

    async mergeFastForward(repoPath, branch) {
      if (!await exists(repoPath, branch)) throw new BranchError(`no branch ${branch}`, { code: 'unknown-branch' });
      const status = await must(repoPath, ['status', '--porcelain', '-z'], 'could not read status');
      const base = await defaultBranch(repoPath);
      const logOnly = status === BEADS_LOG_EDITED
        && !(await changedPaths(repoPath, base, branch)).some((p) => p.toLowerCase() === BEADS_LOG);
      if (status && !logOnly) throw new BranchError('the primary checkout has uncommitted changes; commit or stash them first', { code: 'dirty' });
      const { behind } = await aheadBehind(repoPath, branch);
      if (behind > 0) throw new BranchError(`${branch} is ${behind} commit(s) behind ${base} — not a fast-forward; rebase it first`, { code: 'not-ff' });
      const head = (await must(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'], 'could not read HEAD')).trim();
      if (head !== base) throw new BranchError(`the primary checkout is on ${head}, not ${base}`, { code: 'dirty' });
      // Here and not only in the route: server.js is editable by bead runs, this file is not.
      const locked = await lockedAmong(repoPath, base, await changedPaths(repoPath, base, branch));
      if (locked.length > 0) {
        throw new BranchError(`${branch} changes LaunchBox's own limits (${locked.join(', ')}); review and merge it by hand`, { code: 'guard-files' });
      }
      await must(repoPath, ['merge', '--ff-only', '-q', branch], 'merge refused');
      const sha = (await must(repoPath, ['rev-parse', '--short', 'HEAD'], 'could not read HEAD')).trim();
      return { ok: true, sha };
    },

    async remove(repoPath, branch, { force = false } = {}) {
      if (!await exists(repoPath, branch)) throw new BranchError(`no branch ${branch}`, { code: 'unknown-branch' });
      if (!force) {
        const { ahead } = await aheadBehind(repoPath, branch);
        if (ahead > 0) {
          const base = await defaultBranch(repoPath);
          throw new BranchError(`${branch} has ${ahead} commit(s) ${base} does not — pass force to discard them`, { code: 'unmerged' });
        }
      }
      await must(repoPath, ['branch', force ? '-D' : '-d', branch], 'could not delete branch');
      return { ok: true };
    },

    async refSnapshot(repoPath) {
      const base = await defaultBranch(repoPath);
      const baseSha = (await must(repoPath, ['rev-parse', '--verify', `refs/heads/${base}`], 'could not read default branch sha')).trim();
      const out = await must(repoPath, ['for-each-ref', '--format=%(refname) %(objectname)', `refs/heads/${PREFIX}`], 'could not list scheduler refs');
      const refs = {};
      for (const line of out.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const space = trimmed.indexOf(' ');
        if (space === -1) continue;
        refs[trimmed.slice(0, space)] = trimmed.slice(space + 1);
      }
      return { baseBranch: base, baseSha, refs };
    },

    async checkLeak(repoPath, branch, { hooksDir } = {}) {
      const script = hooksDir ? join(hooksDir, 'leak-check', 'leak-check.sh') : null;
      if (!script || !existsSync(script)) return { ok: true, skipped: true };

      const base = await defaultBranch(repoPath);
      if (!await exists(repoPath, branch)) {
        throw new BranchError(`no branch ${branch}`, { code: 'unknown-branch' });
      }

      const range = `${base}..${branch}`;
      const count = Number((await must(repoPath, [...NO_HOOKS, 'rev-list', '--count', range], 'could not count commits')).trim());
      if (!count) return { ok: true };

      const cfgEmail = await git(repoPath, [...NO_HOOKS, 'config', '--get', 'leak-check.email']);
      const expectedEmail = cfgEmail.ok ? cfgEmail.stdout.trim() : '';
      if (expectedEmail) {
        const emailsOut = await must(repoPath, [...NO_HOOKS, 'log', '--format=%ae%n%ce', range], 'could not read commit emails');
        for (const line of emailsOut.split('\n')) {
          const email = line.trim();
          if (email && email !== expectedEmail) {
            return { ok: false, reason: `commit email ${email} does not match leak-check.email (${expectedEmail})` };
          }
        }
      }

      const tmpRoot = mkdtempSync(join(tmpdir(), 'cs-leak-'));
      const tmpWt = join(tmpRoot, 'wt');
      const msgFile = join(tmpRoot, 'commit-msg.txt');
      try {
        await must(repoPath, [...NO_HOOKS, 'worktree', 'add', '--detach', tmpWt, branch], 'could not create temp worktree');
        await must(tmpWt, [...NO_HOOKS, 'reset', '--soft', base], 'could not reset temp worktree');
        const msgs = await must(repoPath, [...NO_HOOKS, 'log', '--format=%B', range], 'could not read commit messages');
        writeFileSync(msgFile, msgs);

        const env = { ...process.env };
        if (expectedEmail) {
          env.GIT_AUTHOR_NAME = 'LaunchBox';
          env.GIT_AUTHOR_EMAIL = expectedEmail;
          env.GIT_COMMITTER_NAME = 'LaunchBox';
          env.GIT_COMMITTER_EMAIL = expectedEmail;
        }
        const res = await new Promise((resolve) => {
          execFileFn('sh', [script, msgFile], { cwd: tmpWt, env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          });
        });
        if (!res.ok) {
          return { ok: false, reason: (res.stderr || res.stdout || 'leak-check refused branch').trim() };
        }
        return { ok: true };
      } finally {
        await git(repoPath, ['worktree', 'remove', '--force', tmpWt]);
        rmSync(tmpRoot, { recursive: true, force: true });
      }
    },

    async tipOf(repoPath, branch) {
      const out = await must(repoPath, [...NO_HOOKS, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`], `no branch ${branch}`);
      return out.trim();
    },

    async numstat(repoPath, branch) {
      const base = await defaultBranch(repoPath);
      const out = await must(repoPath, [...NO_HOOKS, 'diff', '--numstat', '--no-renames', '-z', '--no-ext-diff', '--no-textconv', `${base}...${branch}`], 'could not diff branch');
      return out.split('\0').filter(Boolean).map((rec) => {
        const [a, d, ...rest] = rec.split('\t');
        const binary = a === '-' && d === '-';
        return { path: rest.join('\t'), added: binary ? 0 : Number(a), deleted: binary ? 0 : Number(d), binary };
      });
    },

    async diffText(repoPath, branch) {
      const base = await defaultBranch(repoPath);
      return must(repoPath, [...NO_HOOKS, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', `${base}...${branch}`], 'could not diff branch');
    },

    async filesAt(repoPath) {
      const base = await defaultBranch(repoPath);
      const out = await must(repoPath, [...NO_HOOKS, 'ls-tree', '-r', '--name-only', '-z', base], 'could not list files');
      return new Set(out.split('\0').filter(Boolean));
    },

    async fileAt(repoPath, path) {
      const base = await defaultBranch(repoPath);
      const r = await git(repoPath, [...NO_HOOKS, 'show', `${base}:${path}`]);
      return r.ok ? r.stdout : null;
    },

    async isAncestor(repoPath, sha) {
      const base = await defaultBranch(repoPath);
      const r = await git(repoPath, [...NO_HOOKS, 'merge-base', '--is-ancestor', sha, `refs/heads/${base}`]);
      return r.ok;
    },

    // Which of these full shas the default branch already has: two git calls however many
    // there are (listed, then listed again minus what the default branch reaches). A sha git
    // does not know is not merged, as with isAncestor.
    async mergedAmong(repoPath, shas) {
      const full = [...new Set(shas)].filter((s) => /^[0-9a-f]{40}$/.test(s));
      const merged = new Set();
      if (full.length === 0) return merged;
      const base = await defaultBranch(repoPath);
      const list = (...extra) => git(repoPath, [...NO_HOOKS, 'rev-list', '--no-walk=unsorted', '--ignore-missing', ...full, ...extra]);
      const [known, unmerged] = await Promise.all([list(), list('--not', `refs/heads/${base}`)]);
      if (!known.ok || !unmerged.ok) {
        for (const s of full) if (await this.isAncestor(repoPath, s)) merged.add(s);
        return merged;
      }
      const notMerged = new Set(unmerged.stdout.split('\n').filter(Boolean));
      for (const s of known.stdout.split('\n').filter(Boolean)) if (!notMerged.has(s)) merged.add(s);
      return merged;
    },

    // The names of every scheduler branch that exists now: one git call however many there are.
    async liveBranches(repoPath) {
      const out = await must(repoPath, [...NO_HOOKS, 'for-each-ref', '--format=%(refname)', `refs/heads/${PREFIX}`], 'could not list branches');
      return new Set(out.split('\n').filter(Boolean).map((r) => r.slice('refs/heads/'.length)));
    },

    async commonDir(repoPath) {
      const out = await must(repoPath, [...NO_HOOKS, 'rev-parse', '--path-format=absolute', '--git-common-dir'], 'could not read git common dir');
      return out.trim();
    },

    async addDetached(repoPath, sha, path) {
      await must(repoPath, [...NO_HOOKS, 'worktree', 'add', '--detach', path, sha], 'could not create worktree');
    },

    async removeWorktree(repoPath, path) {
      await git(repoPath, [...NO_HOOKS, 'worktree', 'remove', '--force', path]);
    },

    async sensitivePaths(repoPath, branch) {
      if (!await exists(repoPath, branch)) throw new BranchError(`no branch ${branch}`, { code: 'unknown-branch' });
      const base = await defaultBranch(repoPath);
      const changed = await changedPaths(repoPath, base, branch);
      if (changed.length === 0) return [];
      const targets = new Set(await hookTargets(repoPath, base));
      const locked = new Set(await lockedAmong(repoPath, base, changed));
      return changed.filter((p) => SENSITIVE_PATH_RE.test(p) || targets.has(p) || locked.has(p));
    },
  };
}
