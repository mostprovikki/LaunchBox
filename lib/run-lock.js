// lib/run-lock.js — LaunchBox's own lock around an unattended run, for an agent that has none.
//
// Claude Code starts a macOS sandbox for each command it runs, and macOS refuses a sandbox inside
// another one. So Claude keeps its own (`lock: 'own'`), and every other agent runs whole under this
// one. Both read the same folders from lib/run-profile.js. Design, and what the lock does not cover:
// docs/superpowers/specs/2026-12-30-run-lock-design.md. Proof: node tools/lock-probe.mjs
//
// SBPL: the last rule that matches wins, so the order in lockProfile() is part of the lock.
import { accessSync, constants, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { BD_RUN_ACTOR } from './beads.js';
import { guardProblem } from './guard-files.js';
import { dataDir } from './paths.js';
import { beadRunEnv, runHooksDir, runSettings, triageSettings, writeRunGitConfig } from './run-profile.js';
import { startRunProxy } from './run-proxy.js';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** 'bead', 'review' or null: what a job row carries, whatever its type. */
export function unattendedKind(params) {
  if (params?._kind === 'triage') return 'review';
  return params && '_beadId' in params ? 'bead' : null;
}

// ------------------------------------------------- what every unattended run is checked for

const nonEmpty = (v) => typeof v === 'string' && v.length > 0;

// The seal (lib/guard-files.js): no unattended run starts under limits the owner has not approved.
// Here and not only in lib/projects.js, which bead runs may edit.
function requireApprovedGuards() {
  const why = guardProblem();
  if (why) throw new Error(why);
}

/** The folders and the environment of a bead run, or a throw that names what is missing. */
export function beadContext(job, ownEnv = []) {
  const p = job.params;
  for (const k of ['_projectPath', '_commonDir', '_projectId']) {
    if (!nonEmpty(p[k])) throw new Error(`bead run ${p._beadId} has no ${k}; refusing to run it unconfined`);
  }
  // Written at activation (lib/projects.js adoptDeclaration). Without it git
  // would find no hooks at all and the leak-check would silently not run.
  const hooks = runHooksDir(p._projectId);
  if (!existsSync(join(hooks, 'commit-msg'))) {
    throw new Error(`project ${p._projectId} has no trusted run hooks; pause and re-activate it`);
  }
  requireApprovedGuards();
  const extra = {
    GIT_CONFIG_GLOBAL: writeRunGitConfig(job.id, p._gitIdentity),
    GIT_CONFIG_NOSYSTEM: '1',
    // Overrides any core.hooksPath in the repo's own config (`.beads/hooks`).
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.hooksPath', GIT_CONFIG_VALUE_0: hooks,
    BEADS_ACTOR: BD_RUN_ACTOR,
  };
  // A bead run's QA instance slot (lib/projects.js, claude-scheduler-9u2): its
  // qa:v2 sandboxes read it to bind that instance's ports, not the primary's.
  if (Number.isInteger(p._qaInstance)) extra.CS_INSTANCE = String(p._qaInstance);
  return {
    dirs: {
      permMode: p.permMode, cwd: job.cwd, projectPath: p._projectPath, commonDir: p._commonDir,
      wtPath: p._wtPath ?? job.cwd, dataDir: dataDir(), beadId: p._beadId,
    },
    env: beadRunEnv(process.env, extra, ownEnv),
  };
}

/** The same for a merge review: one worktree to read, nothing to write. */
export function reviewContext(job, ownEnv = []) {
  const p = job.params;
  const need = { cwd: job.cwd, _projectPath: p._projectPath, _commonDir: p._commonDir, _projectId: p._projectId, 'tipSha (_triage.tipSha)': p._triage?.tipSha };
  for (const [k, v] of Object.entries(need)) {
    if (!nonEmpty(v)) throw new Error(`triage run has no ${k}; refusing to run it unconfined`);
  }
  if ('_beadId' in p) throw new Error('a triage run must not name a bead (_beadId); refusing to run it');
  requireApprovedGuards();
  return {
    dirs: { cwd: job.cwd, projectPath: p._projectPath, commonDir: p._commonDir, dataDir: dataDir() },
    env: beadRunEnv(process.env, {}, ownEnv),
  };
}

// ---------------------------------------------------------------------------- the profile

const str = (p) => {
  if (typeof p !== 'string' || !isAbsolute(p) || /["\\\r\n\0]/.test(p)) throw new Error(`run lock refuses the path ${JSON.stringify(p)}`);
  return `"${p}"`;
};
const real = (p) => { try { return realpathSync(p); } catch { return existsSync(dirname(p)) ? join(realpathSync(dirname(p)), p.slice(dirname(p).length + 1)) : p; } };
const both = (list) => [...new Set(list.flatMap((p) => (p.includes('*') ? [p] : [p, real(p)])))];

// The disk ignores letter case, and a path that does not exist yet is checked as it was typed. So a
// closed path is also matched in any case, with the two odd letters that fold to k and s.
const ANY_CASE = { k: '(k|K|\u212a)', s: '(s|S|\u017f)' };
const anyCase = (p) => [...p].map((c) => {
  const l = c.toLowerCase();
  if (l >= 'a' && l <= 'z') return ANY_CASE[l] ?? `[${l}${l.toUpperCase()}]`;
  return c === '*' ? '[^/]+' : c.replace(/[.^$+?()[\]{}|]/g, '\\$&');
}).join('');
const under = (p) => { str(p); return `(regex #"^${anyCase(p)}(/|$)")`; };
const exactly = (p) => { str(p); return `(regex #"^${anyCase(p)}$")`; };

const rule = (what, filters) => (filters.length ? `(${what}\n  ${[...new Set(filters)].join('\n  ')})` : '');
const inside = (p, root) => p === root || p.startsWith(`${root}/`);

// Folders between a writable root and a closed path in it: moving one away and making it again
// would step round the closed path, and so would moving a prepared one in.
const between = (paths, roots) => paths.flatMap((p) => {
  const out = [];
  for (let d = dirname(p); roots.some((r) => inside(d, r)); d = dirname(d)) out.push(d);
  return out;
});
const ancestors = (paths) => paths.flatMap((p) => { const out = []; for (let d = dirname(p); d !== '/'; d = dirname(d)) out.push(d); return out; });

// Services an ordinary command line program asks for: user and group names, the log, notifications,
// the per-user temp folder. Not here, on purpose: Launch Services, AppleEvents, the keychain,
// preferences. Each lets a program outside the lock do the work.
const MACH = [
  'com.apple.system.opendirectoryd.libinfo', 'com.apple.system.opendirectoryd.membership',
  'com.apple.system.logger', 'com.apple.logd', 'com.apple.system.notification_center', 'com.apple.bsd.dirhelper',
];
// Not /dev/tty: that is the terminal LaunchBox itself runs in.
const DEVICES = ['/dev/null', '/dev/zero', '/dev/dtracehelper', '/dev/ptmx'];

/** The SBPL text. `limits`: { allowWrite, denyWrite, denyRead, allowRead, loopback, proxyPort, mach }. */
export function lockProfile(limits) {
  const allowWrite = both(limits.allowWrite), denyWrite = both(limits.denyWrite);
  const denyRead = both(limits.denyRead), allowRead = both(limits.allowRead ?? []);
  const port = Number(limits.proxyPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('run lock has no proxy port');
  const names = [...MACH, ...(limits.mach ?? [])];
  for (const n of names) if (!/^[A-Za-z0-9._-]+$/.test(n)) throw new Error(`run lock refuses the service ${JSON.stringify(n)}`);
  return [
    '(version 1)', '(deny default)',
    '(allow process-exec process-fork)', '(allow process-info* (target same-sandbox))', '(allow signal (target same-sandbox))',
    '(allow sysctl-read)', '(allow ipc-posix-shm ipc-posix-sem)', '(allow pseudo-tty)',
    rule('allow mach-lookup', names.map((n) => `(global-name "${n}")`)),
    // Files. Read is open and then closed by name, write is closed and then opened by name.
    '(allow file-read*)',
    rule('deny file-read* file-link', denyRead.map(under)),
    rule('allow file-read*', allowRead.map((p) => `(subpath ${str(p)})`)),
    // The way down to a readable folder in a closed one: names and dates, not contents.
    rule('allow file-read-metadata', ancestors(allowRead).map((p) => `(literal ${str(p)})`)),
    rule('allow file-write*', allowWrite.map((p) => `(subpath ${str(p)})`)),
    rule('allow file-write* file-ioctl', DEVICES.map((p) => `(literal ${str(p)})`)),
    // Terminals: every one on this Mac is a file here, the owner's too. Only one that the run opened
    // for itself carries the extension.
    '(deny file-read* file-write* file-ioctl (regex #"^/dev/(tty|cu)"))',
    '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    rule('deny file-write* file-link', denyWrite.map(under)),
    // `.env` anywhere, as lib/run-profile.js has it for Claude; nor moved to a name that opens.
    '(deny file-read* file-link file-write-unlink (regex #"/\\.[eE][nN][vV](\\.[^/]*)?$"))',
    rule('deny file-write-unlink file-write-create', between(denyWrite, allowWrite).map(exactly)),
    // Network. Unix sockets stay closed, so name lookups do too: the proxy does them.
    limits.loopback ? '(allow network-bind network-inbound (local ip "localhost:*"))\n(allow network-outbound (remote ip "localhost:*"))'
      : `(allow network-outbound (remote ip "localhost:${port}"))`,
  ].filter(Boolean).join('\n');
}

// Files Claude's own rules close to its Read tool (denyRules in lib/run-profile.js).
const HOME_CLOSED = ['.claude.json', '.gitconfig', '.npmrc'];

/** What this run may touch: Claude's folders for the same run, plus what the agent itself needs. */
export function lockLimits({ kind, dirs, agentLock, tmp, proxyPort }) {
  const box = (kind === 'bead' ? runSettings(dirs) : triageSettings(dirs)).sandbox;
  const work = kind === 'bead' ? [dirs.cwd, dirs.wtPath].filter(Boolean) : [];
  return {
    allowWrite: [...work, ...box.filesystem.allowWrite, ...(agentLock.write ?? []), tmp],
    denyWrite: box.filesystem.denyWrite,
    denyRead: [...box.filesystem.denyRead, ...HOME_CLOSED.map((f) => join(homedir(), f))],
    allowRead: [...(box.filesystem.allowRead ?? []), ...(kind === 'review' ? [dirs.cwd] : []), ...(agentLock.read ?? [])],
    loopback: box.network.allowLocalBinding === true,
    mach: agentLock.mach ?? [],
    proxyPort,
  };
}

/** The names a locked run may reach. */
export const lockHosts = (kind, agentLock) => [...new Set([...(kind === 'bead' ? ['registry.npmjs.org'] : []), ...(agentLock.hosts ?? [])])];

// --------------------------------------------------------------------------- the launch

// sandbox-exec hides a missing program behind its own exit code; the runner needs ENOENT.
function findProgram(cmd, path) {
  const tries = cmd.includes('/') ? [cmd] : String(path ?? '').split(delimiter).filter(isAbsolute).map((d) => join(d, cmd));
  for (const t of tries) {
    try { accessSync(t, constants.X_OK); if (statSync(t).isFile()) return t; } catch { /* next */ }
  }
  throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' });
}

/**
 * The runner's gate: what to spawn for this job. An ordinary job, and an agent that holds itself,
 * pass as they are. `proxyPort(agentId, kind)` is a port from startRunLocks().
 */
export function lockRun({ job, ext, spec, proxyPort = () => null, lockTool = SANDBOX_EXEC }) {
  const kind = unattendedKind(job.params);
  if (!kind) return spec;
  // An empty id would count as a bead here and as an ordinary job in the extension.
  if (kind === 'bead' && !nonEmpty(job.params._beadId)) throw new Error('a bead run names no bead; refusing to run it');
  const lock = ext.agent?.lock;
  if (!lock || !ext.agent.runs?.includes(kind)) throw new Error(`"${ext.id}" has no lock for an unattended ${kind}; refusing to run it`);
  if (lock === 'own') return spec;
  if (!existsSync(lockTool)) throw new Error(`${lockTool} is missing, so LaunchBox cannot hold this run; refusing to run it`);
  const { dirs, env } = kind === 'bead' ? beadContext(job, ext.agent.env) : reviewContext(job, ext.agent.env);
  const port = proxyPort(ext.id, kind);
  if (!port) throw new Error(`the way out for "${ext.id}" is not running; refusing to run it`);
  const full = { ...env, ...spec.env };
  const program = findProgram(spec.cmd, full.PATH);
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'launchbox-run-')));
  const cleanup = () => rmSync(tmp, { recursive: true, force: true });
  try {
    const profile = lockProfile(lockLimits({ kind, dirs, agentLock: lock, tmp, proxyPort: port }));
    const via = `http://127.0.0.1:${port}`;
    return {
      cmd: lockTool, args: ['-p', profile, program, ...(spec.args ?? [])], envMode: 'replace', cleanup,
      // Set last: neither the daemon nor the extension can point a run past the proxy by mistake.
      env: { ...full, TMPDIR: `${tmp}/`, HTTPS_PROXY: via, https_proxy: via, NO_PROXY: 'localhost,127.0.0.1', no_proxy: 'localhost,127.0.0.1', NODE_USE_ENV_PROXY: '1' },
    };
  } catch (err) { cleanup(); throw err; }
}

/** One proxy for each agent that LaunchBox holds and each kind of run it takes. None today. */
export async function startRunLocks(agents) {
  const proxies = new Map();
  for (const a of agents.list()) {
    if (!a.lock || a.lock === 'own') continue;
    for (const kind of a.runs ?? []) proxies.set(`${a.id}|${kind}`, await startRunProxy({ hosts: lockHosts(kind, a.lock) }));
  }
  return {
    proxyPort: (id, kind) => proxies.get(`${id}|${kind}`)?.port ?? null,
    close: () => Promise.all([...proxies.values()].map((p) => p.close())),
  };
}
