import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { dataDir } from './paths.js';

// What an unattended Claude run (a bead run) may do (claude-scheduler-3xc.2).
//
// Three layers, in order of how much weight they carry:
//   1. The OS sandbox (`sandbox.*`) is the ceiling. Every mode runs Bash inside
//      it, because the gates command runs repo code an injected agent can edit.
//   2. The allowlist (`allowedTools`) decides what runs without a prompt; with
//      `--permission-prompts none` anything else is denied, not asked.
//   3. The deny list is a backstop only: prefix rules are easy to step around
//      (`env git push`, a script), so nothing may rely on it alone.
// Git runs inside the sandbox too, with a run-owned global config and a
// daemon-owned hooks dir, so a repo-committed hook never runs (see runHooksDir).
// That hook is ADVISORY defence in depth, not enforcement (review I2): a run can
// skip it (`--no-verify`, `GIT_CONFIG_COUNT=0`, commit-tree + update-ref). What
// lands on a bead branch still needs checking before it is merged.

// POSIX single-quote: the one quoting that needs no escaping inside.
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const BD_DENIED = ['dolt', 'sync', 'close', 'create', 'label', 'sql', 'delete', 'reopen'];
// Ids and paths are interpolated into permission rules and the prompt.
const BEAD_ID = /^[A-Za-z0-9._-]+$/;
const PROTECTED = ['.scheduler.json', '.claude', '.codex', '.mcp.json', '.gitattributes', '.beads/hooks'];

function checkBeadId(beadId) {
  if (!BEAD_ID.test(String(beadId ?? ''))) throw new Error(`not a usable bead id for a permission rule: ${JSON.stringify(beadId)}`);
}

// No bare Edit/Write/NotebookEdit (review C1): acceptEdits already accepts edits
// inside the working dir, `--restricted` confines the file tools to it, and
// `--permission-prompts none` denies the rest.
export function allowedTools({ permMode, projectPath, beadId, gates }) {
  checkBeadId(beadId);
  const q = shq(projectPath);
  const read = [
    'Read', 'Glob', 'Grep',
    `Bash(bd -C ${q} show ${beadId})`, `Bash(bd -C ${q} show ${beadId} --json)`,
    `Bash(bd -C ${q} update ${beadId} --append-notes:*)`,
  ];
  if (permMode !== 'acceptEdits' && permMode !== 'auto') return read;
  return [
    ...read,
    'Skill', 'TodoWrite',
    ...['status', 'diff', 'log', 'show', 'add', 'commit', 'rev-parse'].map((v) => `Bash(git ${v}:*)`),
    `Bash(${gates ?? 'npm test'})`,
  ];
}

// `//` is an absolute path in a permission rule; a single `/` is project-relative.
const abs = (p) => `//${String(p).replace(/^\/+/, '')}`;

export function denyRules({ projectPath, dataDir: d, beadId = null, cwd = null }) {
  const q = shq(projectPath);
  const bd = [`bd`, `bd -C ${q}`];
  if (beadId !== null) checkBeadId(beadId);
  return [
    ...['push', '-C', 'remote', 'config', '-c'].map((v) => `Bash(git ${v}:*)`),
    ...['gh', 'curl', 'wget', 'nc', 'ssh', 'scp', 'open', 'osascript', 'dolt'].map((c) => `Bash(${c}:*)`),
    ...bd.flatMap((b) => BD_DENIED.map((v) => `Bash(${b} ${v}:*)`)),
    // The allowed note verb with a status or label change after the id.
    ...(beadId === null ? [] : bd.flatMap((b) => ['--status', '--add-label'].map((f) => `Bash(${b} update ${beadId} ${f}:*)`))),
    `Read(${abs(d)}/**)`,
    'Read(~/.ssh/**)', 'Read(~/.config/gh/**)', 'Read(~/.claude.json)', 'Read(~/.gitconfig)', 'Read(~/.npmrc)',
    'Read(**/.env)', 'Read(**/.env.*)',
    'Edit(.scheduler.json)', 'Edit(.claude/**)', 'Edit(.mcp.json)', 'Edit(.beads/hooks/**)', 'Edit(.codex/**)', 'Edit(.gitattributes)',
    // Absolute, so they hold in the primary checkout and the data dir too, not
    // only relative to the working dir (review C1). Edit rules cover every file
    // tool that writes.
    `Edit(${abs(d)}/**)`,
    // Not `.beads/**` in the checkout: an Edit deny also becomes a sandbox write
    // deny (fix-round probe: bd then failed "openat LOCK: operation not
    // permitted"), and bd must write its database there.
    ...['.scheduler.json', '.claude/**', '.beads/hooks/**', '.mcp.json', '.codex/**', '.gitattributes']
      .map((p) => `Edit(${abs(projectPath)}/${p})`),
    // A worktree's `.beads` is hollow, so all of it is off limits there.
    ...(cwd && join(cwd, '.beads') !== join(projectPath, '.beads') ? [`Edit(${abs(cwd)}/.beads/**)`] : []),
    'WebFetch', 'WebSearch',
  ];
}

// Sandbox paths and permission rules are globs (probe: a `worktrees/*/...`
// denyWrite matched, its siblings stayed writable). A path with a glob character
// would match more than itself in allowWrite and could miss itself in denyWrite,
// and no escape is documented, so such a path is refused rather than guessed at.
const GLOB = /[*?[\]{}]/;

export function runSettings({ permMode, cwd, projectPath, commonDir, dataDir: d, beadId = null }) {
  for (const [k, v] of Object.entries({ cwd, projectPath, commonDir, dataDir: d })) {
    if (typeof v !== 'string' || !v.startsWith('/')) throw new Error(`run profile needs an absolute ${k}, got ${JSON.stringify(v)}`);
    if (GLOB.test(v)) throw new Error(`run profile refuses a ${k} with a glob character: ${v}`);
  }
  return {
    permissions: { deny: denyRules({ projectPath, dataDir: d, beadId, cwd }) },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: permMode === 'auto',
      allowUnsandboxedCommands: false,
      // Loopback binding: the gates and the QA sandboxes listen on localhost ports.
      network: { allowedDomains: ['registry.npmjs.org'], allowLocalBinding: true },
      filesystem: {
        // git writes objects and refs to the common dir; bd writes its database.
        allowWrite: [commonDir, join(projectPath, '.beads')],
        denyWrite: [
          join(commonDir, 'config'), join(commonDir, 'hooks'),
          // Per-worktree config (read when extensions.worktreeConfig is on): a
          // core.fsmonitor there would run in the daemon's own `git status` (review I1).
          join(commonDir, 'config.worktree'), join(commonDir, 'worktrees/*/config.worktree'),
          ...[cwd, projectPath].flatMap((b) => PROTECTED.map((p) => join(b, p))),
          // The worktree's `.beads` is hollow; with no worktree it IS the real
          // database dir, which bd must write (review M1).
          ...(join(cwd, '.beads') === join(projectPath, '.beads') ? [] : [join(cwd, '.beads')]),
        ],
        denyRead: [d, join(homedir(), '.ssh'), join(homedir(), '.config/gh'), join(homedir(), '.gnupg')],
        // Step 0 probe: with all of the data dir unreadable, git died on
        // "unable to access <run gitconfig>" before every command, and the
        // trusted hook could not be read. These two hold no secret.
        allowRead: [join(d, 'run-git'), join(d, 'run-hooks')],
      },
    },
  };
}

// git config values are line-based: a newline would start a new section.
function value(v) {
  const s = String(v);
  if (/[\r\n]/.test(s)) throw new Error(`git identity value contains a line break: ${JSON.stringify(s)}`);
  return /[";#\\]|^\s|\s$/.test(s) ? `"${s.replace(/[\\"]/g, '\\$&')}"` : s;
}

// The run's GIT_CONFIG_GLOBAL. `useConfigOnly` is unconditional: without it git
// falls back to `<login>@<host>.local` when no identity is set (review C3).
export function runGitConfig({ name, email, leakCheckEmail = null }) {
  const lines = ['[user]', '\tuseConfigOnly = true'];
  if (name && email) lines.push(`\tname = ${value(name)}`, `\temail = ${value(email)}`);
  lines.push('[credential]', '\thelper =', '[core]', '\taskPass =');
  // The trusted leak-check reads this, and it lived in the global config the
  // line above replaces (Step 0 probe: every commit refused "no expected address").
  if (leakCheckEmail) lines.push('[leak-check]', `\temail = ${value(leakCheckEmail)}`);
  return `${lines.join('\n')}\n`;
}

export function writeRunGitConfig(jobId, identity) {
  if (!/^[A-Za-z0-9._-]+$/.test(String(jobId ?? ''))) throw new Error(`not a usable job id for a run gitconfig: ${jobId}`);
  const dir = join(dataDir(), 'run-git');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `${jobId}.gitconfig`);
  writeFileSync(path, runGitConfig(identity ?? { name: null, email: null }), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

// Daemon-owned `core.hooksPath` for a project's bead runs. The repo's own hooks
// dir (often the tracked `.beads/hooks`) is agent-editable, so it never runs.
// Advisory: it catches an honest mistake, not a run that means to get round it.
export const runHooksDir = (projectId) => join(dataDir(), 'run-hooks', projectId);

// The project's git common dir, resolved, or null when it is not a repo.
function projectCommonDir(path) {
  try {
    const out = execFileSync('git', ['-C', path, 'rev-parse', '--path-format=absolute', '--git-common-dir'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 });
    return realpathSync(out.trim());
  } catch {
    return null;
  }
}

// Dereference symlinks while copying into staging so broken links or cycles fail
// before any live hooks dir is replaced (Node's cpSync silently preserves dangling
// symlinks and aborts on loops).
function copyDirDereferenced(src, dst, seen = new Set()) {
  const st = statSync(src);
  if (st.isDirectory()) {
    const key = `${st.dev}:${st.ino}`;
    if (seen.has(key)) throw Object.assign(new Error(`directory symlink cycle at ${src}`), { code: 'ELOOP' });
    seen.add(key);
    mkdirSync(dst, { recursive: true, mode: 0o700 });
    try {
      for (const name of readdirSync(src)) {
        copyDirDereferenced(join(src, name), join(dst, name), seen);
      }
    } finally {
      seen.delete(key);
    }
    return;
  }
  if (!st.isFile()) throw new Error(`refusing non-regular file in leak-check: ${src}`);
  copyFileSync(src, dst);
  chmodSync(dst, st.mode & 0o777);
}

// Taken at activation, the human-approved moment, and never refreshed by a run.
//
// Scoped to the project's own repo. GIT_CONFIG_COUNT reaches every git the run
// starts, so without the check the gates' fixture repos ran the leak-check too
// (Step 0 probe: 24 of this repo's own tests failed, "AUTHOR email is <t@t>").
// A repo that is not the project's has nothing to leak into it. When the common
// dir cannot be resolved here, the check is left out and every commit is checked.
export function installRunHooks(project) {
  const dir = runHooksDir(project.id);
  const parent = dirname(dir);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  chmodSync(parent, 0o700);
  const stage = mkdtempSync(join(parent, `.${basename(dir)}.tmp-`));
  chmodSync(stage, 0o700);
  const backup = `${stage}.bak`;
  try {
    const src = join(project.path, '.claude/skills/leak-check');
    let hook = '#!/bin/sh\nexit 0\n';
    if (existsSync(join(src, 'leak-check.sh'))) {
      copyDirDereferenced(src, join(stage, 'leak-check'));
      const common = projectCommonDir(project.path);
      const scope = common
        ? `got=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)" && pwd -P) || exit 1\n[ "$got" = ${shq(common)} ] || exit 0\n`
        : '';
      hook = `#!/bin/sh\n${scope}exec sh ${shq(join(dir, 'leak-check/leak-check.sh'))} "$@"\n`;
    }
    writeFileSync(join(stage, 'commit-msg'), hook, { mode: 0o700 });
    chmodSync(join(stage, 'commit-msg'), 0o700);

    let backedUp = false;
    try {
      renameSync(dir, backup);
      backedUp = true;
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
    try {
      renameSync(stage, dir);
    } catch (err) {
      if (backedUp) {
        try { renameSync(backup, dir); } catch { /* best-effort restore */ }
      }
      throw err;
    }
    if (backedUp) rmSync(backup, { recursive: true, force: true });
    return { dir, sha256: createHash('sha256').update(hook).digest('hex') };
  } finally {
    rmSync(stage, { recursive: true, force: true });
    rmSync(backup, { recursive: true, force: true });
  }
}
