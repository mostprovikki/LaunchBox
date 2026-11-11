import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

// POSIX single-quote: the one quoting that needs no escaping inside.
export const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

const BD_DENIED = ['dolt', 'sync', 'close', 'create', 'label'];
const PROTECTED = ['.scheduler.json', '.claude', '.codex', '.mcp.json', '.gitattributes', '.beads/hooks'];

export function allowedTools({ permMode, projectPath, beadId, gates }) {
  const q = shq(projectPath);
  const read = [
    'Read', 'Glob', 'Grep',
    `Bash(bd -C ${q} show ${beadId})`, `Bash(bd -C ${q} show ${beadId} --json)`,
    `Bash(bd -C ${q} update ${beadId} --append-notes:*)`,
  ];
  if (permMode !== 'acceptEdits' && permMode !== 'auto') return read;
  return [
    ...read,
    'Edit', 'Write', 'NotebookEdit', 'Skill', 'TodoWrite',
    ...['status', 'diff', 'log', 'show', 'add', 'commit', 'rev-parse'].map((v) => `Bash(git ${v}:*)`),
    `Bash(${gates ?? 'npm test'})`,
  ];
}

export function denyRules({ projectPath, dataDir: d }) {
  const q = shq(projectPath);
  return [
    ...['push', '-C', 'remote', 'config', '-c'].map((v) => `Bash(git ${v}:*)`),
    ...['gh', 'curl', 'wget', 'nc', 'ssh', 'scp', 'open', 'osascript', 'dolt'].map((c) => `Bash(${c}:*)`),
    ...BD_DENIED.map((v) => `Bash(bd ${v}:*)`),
    ...BD_DENIED.map((v) => `Bash(bd -C ${q} ${v}:*)`),
    // `//` is an absolute path in a permission rule; a single `/` is project-relative.
    `Read(//${d.replace(/^\/+/, '')}/**)`,
    'Read(~/.ssh/**)', 'Read(~/.config/gh/**)', 'Read(~/.claude.json)', 'Read(~/.gitconfig)', 'Read(~/.npmrc)',
    'Read(**/.env)', 'Read(**/.env.*)',
    'Edit(.scheduler.json)', 'Edit(.claude/**)', 'Edit(.mcp.json)', 'Edit(.beads/**)', 'Edit(.codex/**)', 'Edit(.gitattributes)',
    'WebFetch', 'WebSearch',
  ];
}

export function runSettings({ permMode, cwd, projectPath, commonDir, dataDir: d }) {
  return {
    permissions: { deny: denyRules({ projectPath, dataDir: d }) },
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
          ...[cwd, projectPath].flatMap((b) => PROTECTED.map((p) => join(b, p))),
          join(cwd, '.beads'),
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

// Taken at activation, the human-approved moment, and never refreshed by a run.
//
// Scoped to the project's own repo. GIT_CONFIG_COUNT reaches every git the run
// starts, so without the check the gates' fixture repos ran the leak-check too
// (Step 0 probe: 24 of this repo's own tests failed, "AUTHOR email is <t@t>").
// A repo that is not the project's has nothing to leak into it. When the common
// dir cannot be resolved here, the check is left out and every commit is checked.
export function installRunHooks(project) {
  const dir = runHooksDir(project.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const src = join(project.path, '.claude/skills/leak-check');
  let hook = '#!/bin/sh\nexit 0\n';
  if (existsSync(join(src, 'leak-check.sh'))) {
    cpSync(src, join(dir, 'leak-check'), { recursive: true, dereference: true });
    const common = projectCommonDir(project.path);
    const scope = common
      ? `got=$(cd "$(git rev-parse --path-format=absolute --git-common-dir)" && pwd -P) || exit 1\n[ "$got" = ${shq(common)} ] || exit 0\n`
      : '';
    hook = `#!/bin/sh\n${scope}exec sh ${shq(join(dir, 'leak-check/leak-check.sh'))} "$@"\n`;
  }
  writeFileSync(join(dir, 'commit-msg'), hook, { mode: 0o700 });
  chmodSync(join(dir, 'commit-msg'), 0o700);
  return { dir, sha256: createHash('sha256').update(hook).digest('hex') };
}
