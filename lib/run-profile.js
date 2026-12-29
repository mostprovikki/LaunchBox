import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { dataDir } from './paths.js';
import { LOCKED, locksRepo } from './guard-files.js';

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

const ENV_ALLOW = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ',
]);

// Allowlist the daemon environment passed to an unattended bead run, then merge
// the run's own overrides (git config, CS_INSTANCE, BEADS_ACTOR). `own`: the prefixes of the
// agent's own variables. Its key is for it alone, never for another agent.
export function beadRunEnv(base = {}, extra = {}, own = []) {
  const out = {};
  for (const [k, v] of Object.entries(base ?? {})) {
    if (v !== undefined && (ENV_ALLOW.has(k) || own.some((p) => k.startsWith(p)))) {
      out[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

const BD_DENIED = ['dolt', 'sync', 'close', 'create', 'label', 'sql', 'delete', 'reopen'];
// Ids and paths are interpolated into permission rules and the prompt.
const BEAD_ID = /^[A-Za-z0-9._-]+$/;
const PROTECTED = ['.scheduler.json', '.claude', '.codex', '.mcp.json', '.gitattributes', '.beads/hooks', '.git'];
const EDIT_PROTECTED = ['.scheduler.json', '.claude/**', '.mcp.json', '.beads/hooks/**', '.codex/**', '.gitattributes', '.git', '.git/**'];
const WT_EDIT_PROTECTED = ['.scheduler.json', '.claude/**', '.beads/**', '.mcp.json', '.codex/**', '.gitattributes', '.git', '.git/**'];
const COMMON_EDIT_PROTECTED = ['config', 'config.worktree', 'hooks/**', 'worktrees/*/config.worktree', 'worktrees/*/commondir', 'worktrees/*/gitdir'];
// A bead run may do two things to its own bead: read it and append a note. Every other flag of
// `bd update` (bd 1.1.0 `--help`) is denied, long and short, because the allow rule is a prefix
// match and anything may follow `--append-notes`. Left allowed: --json, -q/--quiet, -v/--verbose,
// --profile, --readonly, --ignore-schema-skew, -h/--help. Short flags are matched as a prefix, so
// glued `-sclosed` is caught too; the cost is a note word starting `-s`, `-a`, `-d`, `-e`, `-p`,
// `-t` or `-C` (`mkdir -p`) is refused.
const BD_UPDATE_FLAGS = [
  // what the bead says or is
  '--acceptance', '--allow-empty-description', '--await-id', '--body-file', '--defer', '--description', '--design',
  '--design-file', '--due', '--ephemeral', '--estimate', '--external-ref', '--history', '--metadata', '--no-history',
  '--notes', '--parent', '--persistent', '--priority', '--session', '--set-metadata', '--spec-id', '--stdin', '--title',
  '--type', '--unset-metadata',
  // state, labels, ownership
  '--status', '--add-label', '--remove-label', '--set-labels', '--claim', '--assignee', '--owner',
  // where bd writes and who is recorded as acting
  '--actor', '--db', '--directory', '--global', '--dolt-auto-commit', '--sandbox',
  // short forms: -s status, -a assignee, -d description, -t type, -p priority, -e estimate, -C directory
  '-s', '-a', '-d', '-t', '-p', '-e', '-C',
];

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

// Sandbox paths and permission rules are globs (probe: a `worktrees/*/...`
// denyWrite matched, its siblings stayed writable). A path with a glob character,
// parenthesis or line break would match more than itself in allowWrite, break
// out of a `Tool(...)` rule, or miss itself in denyWrite, so it is refused.
const GLOB = /[*?[\]{}()\r\n]/;

function checkSafePath(k, v) {
  if (typeof v !== 'string' || !v.startsWith('/')) {
    throw new Error(`run profile needs an absolute ${k}, got ${JSON.stringify(v)}`);
  }
  if (GLOB.test(v)) {
    throw new Error(`run profile refuses a ${k} with a glob character: ${v}`);
  }
}

// Resolve symlinks to their physical path while keeping synthetic non-existent
// unit-test paths (`/wt`, `/repo`, `/data`) intact on ENOENT.
function safeRealpath(p) {
  let cur = p;
  const tail = [];
  for (;;) {
    try {
      const r = realpathSync(cur);
      return tail.length ? join(r, ...tail.reverse()) : r;
    } catch (err) {
      if (err?.code !== 'ENOENT') return p;
      const parent = dirname(cur);
      if (parent === cur) return p;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function pathVariants(p) {
  const real = safeRealpath(p);
  if (real === p) return [p];
  checkSafePath('resolved path', real);
  return [p, real];
}

const isGitEntry = (p) => p === '.git' || p === '.git/**';
const samePath = (a, b) => a !== null && b !== null && (a === b || safeRealpath(a) === safeRealpath(b));

// The owner's private records, under the home directory: no run reads or edits them
// (claude-scheduler-12c). Both the plain and the physical path, in case one is a link.
const OWNER_PRIVATE = ['Documents/Financials'];
const privateDirs = () => OWNER_PRIVATE.flatMap((p) => pathVariants(join(homedir(), p)));

// Every locked file under each base, logical and physical path; none in another project's repo.
function lockedPaths(projectPath, bases) {
  if (!locksRepo(projectPath)) return [];
  return [...new Set(bases.filter(Boolean).flatMap(pathVariants))].flatMap((b) => LOCKED.map((f) => join(b, f)));
}

export function denyRules({ projectPath, dataDir: d, beadId = null, cwd = null, commonDir = null, wtPath = null }) {
  checkSafePath('projectPath', projectPath);
  checkSafePath('dataDir', d);
  for (const [k, v] of Object.entries({ cwd, commonDir, wtPath })) {
    if (v !== null) checkSafePath(k, v);
  }
  if (beadId !== null) checkBeadId(beadId);

  const q = shq(projectPath);
  const bd = ['bd', `bd -C ${q}`];
  const dVars = pathVariants(d);
  const ppVars = pathVariants(projectPath);
  const cwdVars = cwd ? pathVariants(cwd) : [];
  const wtVars = wtPath ? pathVariants(wtPath) : [];
  const commonVars = commonDir ? pathVariants(commonDir) : [];

  const rules = [
    ...['push', '-C', 'remote', 'config', '-c'].map((v) => `Bash(git ${v}:*)`),
    ...['gh', 'curl', 'wget', 'nc', 'ssh', 'scp', 'open', 'osascript', 'dolt'].map((c) => `Bash(${c}:*)`),
    ...bd.flatMap((b) => BD_DENIED.map((v) => `Bash(${b} ${v}:*)`)),
    // The allowed note verb with any flag but a note or output flag anywhere after the id.
    // The shape matters. Live probes (claude 2.1.357, 2026-12-23): a rule that has a `*` in the
    // middle AND the `:*` ending never matches, so `... * --status:*` let `--status closed` through
    // after a note. A whole-command glob with the star glued to the flag does match, for
    // `--f x`, `--f=x`, a last `--f`, and a glued short `-sclosed`.
    ...(beadId === null ? [] : bd.flatMap((b) => BD_UPDATE_FLAGS.flatMap((f) => [
      `Bash(${b} update ${beadId} ${f}*)`,
      `Bash(${b} update ${beadId} * ${f}*)`,
    ]))),
    // A worktree under the data dir stays reachable; everything else there is denied.
    ...(wtPath ? dataDirDenies('Read', d, wtPath) : dVars.map((x) => `Read(${abs(x)}/**)`)),
    'Read(~/.ssh/**)', 'Read(~/.config/gh/**)', 'Read(~/.frontdesk/**)', 'Read(~/.claude.json)', 'Read(~/.gitconfig)', 'Read(~/.npmrc)',
    ...privateDirs().flatMap((p) => [`Read(${abs(p)}/**)`, `Edit(${abs(p)}/**)`]),
    'Read(**/.env)', 'Read(**/.env.*)',
    ...EDIT_PROTECTED.map((p) => `Edit(${p})`),
    // Absolute, so they hold in the primary checkout and the data dir too, not
    // only relative to the working dir (review C1). Edit rules cover every file
    // tool that writes.
    ...(wtPath ? dataDirDenies('Edit', d, wtPath) : dVars.map((x) => `Edit(${abs(x)}/**)`)),
    // Not `.beads/**` in the checkout: an Edit deny also becomes a sandbox write
    // deny (fix-round probe: bd then failed "openat LOCK: operation not
    // permitted"), and bd must write its database there.
    // Not the primary's `.git` when it IS the common dir: an Edit deny there becomes a
    // sandbox write deny and git could not write objects, refs or the index. The common
    // dir's config, hooks and worktree admin files stay denied below.
    ...ppVars.flatMap((pp) => EDIT_PROTECTED
      .filter((p) => !(isGitEntry(p) && commonDir && samePath(join(pp, '.git'), commonDir)))
      .map((p) => `Edit(${abs(pp)}/${p})`)),
    ...cwdVars.flatMap((c) => ['.git', '.git/**'].map((p) => `Edit(${abs(c)}/${p})`)),
    // A worktree's `.beads` is hollow, so all of it is off limits there.
    ...(cwd && !samePath(join(cwd, '.beads'), join(projectPath, '.beads'))
      ? cwdVars.map((c) => `Edit(${abs(c)}/.beads/**)`)
      : []),
    // When config.cwd is nested below the worktree root, protect the worktree root too.
    ...(wtPath && !samePath(wtPath, projectPath) && !samePath(wtPath, cwd)
      ? wtVars.flatMap((wt) => WT_EDIT_PROTECTED.map((p) => `Edit(${abs(wt)}/${p})`))
      : []),
    ...(wtPath && !samePath(wtPath, projectPath) && samePath(wtPath, cwd) && wtPath !== cwd
      ? wtVars.flatMap((wt) => ['.beads/**', '.git', '.git/**'].map((p) => `Edit(${abs(wt)}/${p})`))
      : []),
    // LaunchBox's own limits, when the run works on LaunchBox itself (lib/guard-files.js).
    ...lockedPaths(projectPath, [wtPath, cwd, projectPath]).map((p) => `Edit(${abs(p)})`),
    ...commonVars.flatMap((cd) => COMMON_EDIT_PROTECTED.map((p) => `Edit(${abs(cd)}/${p})`)),
    'WebFetch', 'WebSearch',
  ];
  return [...new Set(rules)];
}

// What no run may read: the data dir (its variants), the owner's credential folders and private records.
function sandboxDenyRead(dVars) {
  return [...new Set([...dVars, join(homedir(), '.ssh'), join(homedir(), '.config/gh'), join(homedir(), '.gnupg'), join(homedir(), '.frontdesk'), ...privateDirs()])];
}

export function runSettings({ permMode, cwd, projectPath, commonDir, dataDir: d, beadId = null, wtPath = null }) {
  for (const [k, v] of Object.entries({ cwd, projectPath, commonDir, dataDir: d })) {
    checkSafePath(k, v);
  }
  if (wtPath !== null) checkSafePath('wtPath', wtPath);

  const dVars = pathVariants(d);
  const commonVars = pathVariants(commonDir);
  const bases = [...new Set([wtPath, cwd, projectPath].filter(Boolean).flatMap(pathVariants))];
  const hollowBeads = [cwd, wtPath]
    .filter((b) => b && !samePath(join(b, '.beads'), join(projectPath, '.beads')))
    .flatMap((b) => pathVariants(b).map((v) => join(v, '.beads')));

  return {
    permissions: { deny: denyRules({ projectPath, dataDir: d, beadId, cwd, commonDir, wtPath }) },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: permMode === 'auto',
      allowUnsandboxedCommands: false,
      // Loopback binding: the gates and the QA sandboxes listen on localhost ports.
      network: { allowedDomains: ['registry.npmjs.org'], allowLocalBinding: true },
      filesystem: {
        // git writes objects and refs to the common dir; bd writes its database.
        allowWrite: [commonDir, join(projectPath, '.beads')],
        denyWrite: [...new Set([
          ...commonVars.flatMap((cd) => [
            join(cd, 'config'), join(cd, 'hooks'),
            // Per-worktree config (read when extensions.worktreeConfig is on): a
            // core.fsmonitor there would run in the daemon's own `git status` (review I1).
            join(cd, 'config.worktree'), join(cd, 'worktrees/*/config.worktree'),
            // Redirecting worktree admin files lets a run point snapshot() at forged config.
            join(cd, 'worktrees/*/commondir'), join(cd, 'worktrees/*/gitdir'),
          ]),
          // A base whose `.git` is the common dir must stay writable for git.
          ...bases.flatMap((b) => PROTECTED
            .filter((p) => !(p === '.git' && samePath(join(b, '.git'), commonDir)))
            .map((p) => join(b, p))),
          // The worktree's `.beads` is hollow; with no worktree it IS the real
          // database dir, which bd must write (review M1).
          ...hollowBeads,
          ...lockedPaths(projectPath, bases),
        ])],
        denyRead: sandboxDenyRead(dVars),
        // Step 0 probe: with all of the data dir unreadable, git died on
        // "unable to access <run gitconfig>" before every command, and the
        // trusted hook could not be read. These two hold no secret.
        // The bead run's own worktree, when it lives under the data dir (the default).
        allowRead: [...new Set([
          ...dVars.flatMap((x) => [join(x, 'run-git'), join(x, 'run-hooks')]),
          ...(wtPath && insideData(dVars, wtPath) ? pathVariants(wtPath) : []),
        ])],
      },
    },
  };
}

// Merge triage (a reviewer run): reads inside one worktree and nothing else. Under
// `--permission-mode dontAsk`, `Read(//<dir>/**)` lets Read, Glob and Grep work inside
// <dir> and refuses them elsewhere (live probe, installed CLI), so no bare tool names.
export function triageAllowedTools({ cwd }) {
  checkSafePath('cwd', cwd);
  return pathVariants(cwd).map((v) => `Read(${abs(v)}/**)`);
}

function insideData(dVars, p) {
  const pv = pathVariants(p);
  return dVars.some((dv) => pv.some((kv) => {
    const r = relative(safeRealpath(dv), safeRealpath(kv));
    return r !== '' && !r.startsWith('..') && !isAbsolute(r);
  }));
}

// `tool` (Read or Edit) deny rules for data dir `d` that leave directory `keep` open (a
// worktree under the data dir). Walks from `d` down to `keep`, denying every sibling on the way.
function dataDirDenies(tool, d, keep) {
  const keepVars = pathVariants(keep);
  const out = [];
  for (const dv of pathVariants(d)) {
    let rel = null;
    for (const kv of keepVars) {
      // Compared by real path, so the /var and /private/var spellings of one dir agree.
      const r = relative(safeRealpath(dv), safeRealpath(kv));
      if (r === '') throw new Error('a run must never be given the data dir as its worktree');
      if (!r.startsWith('..') && !isAbsolute(r)) { rel = r; break; }
    }
    if (rel === null) { out.push(`${tool}(${abs(dv)}/**)`); continue; }
    let dir = dv;
    for (const seg of rel.split(sep)) {
      for (const name of readdirSync(dir)) {
        if (name === seg || GLOB.test(name)) continue;
        const e = join(dir, name);
        out.push(`${tool}(${abs(e)})`, `${tool}(${abs(e)}/**)`);
      }
      dir = join(dir, seg);
    }
  }
  return out;
}

const TRIAGE_DENY_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'];

export function triageSettings({ cwd, projectPath, commonDir, dataDir: d }) {
  for (const [k, v] of Object.entries({ cwd, projectPath, commonDir, dataDir: d })) checkSafePath(k, v);
  const blanket = new Set(pathVariants(d).map((v) => `Read(${abs(v)}/**)`));
  return {
    permissions: { deny: [...new Set([
      ...denyRules({ projectPath, dataDir: d, cwd, commonDir }).filter((r) => !blanket.has(r)),
      ...dataDirDenies('Read', d, cwd),
      // The reviewer never writes: keep the whole primary `.git` denied (denyRules drops it
      // when it is the common dir, for bead runs).
      ...pathVariants(projectPath).flatMap((pp) => [`Edit(${abs(pp)}/.git)`, `Edit(${abs(pp)}/.git/**)`]),
      ...TRIAGE_DENY_TOOLS,
    ])] },
    sandbox: {
      enabled: true,
      autoAllowBashIfSandboxed: false,
      allowUnsandboxedCommands: false,
      network: { allowedDomains: [], allowLocalBinding: false },
      filesystem: {
        allowWrite: [],
        denyWrite: [...new Set([cwd, projectPath, commonDir].flatMap(pathVariants))],
        denyRead: sandboxDenyRead(pathVariants(d)),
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
