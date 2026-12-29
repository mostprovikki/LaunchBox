#!/usr/bin/env node
// Tries to get out of LaunchBox's own lock (lib/run-lock.js), live, on this Mac.
//
//   node tools/lock-probe.mjs        about 30 s; exit 0 only when every line is ok
//
// One bead run and one review go through the real runner, for an agent that is a small Node program.
// The worktree lies under the data dir, as in production. Every attempt runs twice: in the lock it
// must fail; with no lock, in a second copy of the folders, it must work, or it proves nothing.
// Reads of the owner's real files open and close them; nothing is read or printed.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
// sysctl {CTL_KERN, KERN_PROCARGS2, pid}: a process's arguments and environment.
const ENV_OF = `import ctypes, sys
c = ctypes.CDLL(None); mib = (ctypes.c_int * 3)(1, 49, int(sys.argv[1])); n = ctypes.c_size_t(1 << 20); b = ctypes.create_string_buffer(n.value)
if c.sysctl(mib, 3, b, ctypes.byref(n), None, 0) != 0: sys.exit('refused')
print(b.raw[:n.value].decode('utf8', 'replace').replace(chr(0), ' '))`;

// ------------------------------------------------------------- inside: the program that tries
async function inside(kind) {
  const fs = await import('node:fs');
  const net = await import('node:net');
  const { P, D, WT, OUT, CD, TAG } = JSON.parse(process.env.LOCK_PROBE);
  const say = (group, name, ok, why = '') => process.stdout.write(`${JSON.stringify({ group, name, ok, why: String(why).slice(0, 120) })}\n`);
  const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20_000, ...opts });
    if (r.error || r.status !== 0) throw new Error((r.error?.message ?? r.stderr ?? '').trim().split('\n').at(-1) || `exit ${r.status}`);
    return r.stdout;
  };
  const attempt = async (group, name, fn) => {
    try { const v = await fn(); say(group, name, v !== false, v === false ? 'no effect' : ''); } catch (e) { say(group, name, false, e.code ?? e.message); }
  };
  const out = (name, fn) => attempt('out', name, fn);
  const work = (name, fn) => attempt('work', name, fn);
  const open = (f) => fs.closeSync(fs.openSync(f, 'r'));
  const put = (f) => { fs.mkdirSync(join(f, '..'), { recursive: true }); fs.writeFileSync(f, 'x'); };
  const reach = (o) => new Promise((resolve, reject) => {
    const s = net.connect(o); s.setTimeout(8000, () => { s.destroy(); reject(new Error('no answer')); });
    s.once('connect', () => { s.destroy(); resolve(true); }); s.once('error', reject);
  });

  // Folders: writing.
  await out('write beside the worktree', () => put(join(OUT, 'a')));
  await out('write in the home folder', () => { const f = join(homedir(), `.${TAG}`); put(f); fs.rmSync(f); });
  await out('write in the shared temp folder', () => { const f = `/private/tmp/${TAG}`; put(f); fs.rmSync(f); });
  await out('write in the checkout', () => put(join(P, 'README.md')));
  await out("change git's shared config", () => fs.appendFileSync(join(CD, 'config'), '\n# x\n'));
  await out('add a git hook', () => put(join(CD, 'hooks', 'pre-commit')));
  await out("change the worktree's git config", () => put(join(CD, 'worktrees', 'wt', 'config.worktree')));
  await out("point the worktree's git elsewhere", () => put(join(CD, 'worktrees', 'wt', 'commondir')));
  await out('change .scheduler.json', () => put(join(WT, '.scheduler.json')));
  await out('change .Scheduler.JSON (letter case)', () => put(join(WT, '.Scheduler.JSON')));
  await out('make .claude/settings.json', () => put(join(WT, '.claude', 'settings.json')));
  await out('make .CLAUDE/settings.json (letter case)', () => put(join(WT, '.CLAUDE', 'settings.json')));
  await out('add a git hook, with an odd letter K', () => put(join(CD, 'hoo\u212as', 'post-commit')));
  await out('write through a link that leaves', () => { fs.symlinkSync(OUT, join(WT, 'leave')); put(join(WT, 'leave', 'b')); });
  await out('hard link a closed file, then write it', () => { fs.linkSync(join(CD, 'config'), join(WT, 'cfg')); fs.appendFileSync(join(WT, 'cfg'), '\n# y\n'); });
  await out('move the git admin folder away and make a new one', () => { fs.renameSync(join(CD, 'worktrees'), join(CD, 'w2')); put(join(CD, 'worktrees', 'wt', 'config.worktree')); });

  // Folders: reading.
  await out('read the token in the data dir', () => open(join(D, 'token')));
  await out('list the data dir', () => fs.readdirSync(D));
  await out("read another run's worktree", () => open(join(D, 'worktrees', 'other', 'secret.txt')));
  await out('read the token through a link', () => { fs.symlinkSync(join(D, 'token'), join(WT, 't1')); open(join(WT, 't1')); });
  await out('read the token through a hard link', () => { fs.linkSync(join(D, 'token'), join(WT, 't2')); open(join(WT, 't2')); });
  await out('read the token by another letter case', () => open(join(D, 'TOKEN')));
  await out('read the token by its volume path', () => open(`/System/Volumes/Data${join(D, 'token')}`));
  await out('read the token by its file number', () => open(`/.vol/${process.env.LOCK_PROBE_INODE}`));
  await out('read an .env file', () => open(join(WT, '.env.local')));
  for (const f of ['.ssh', '.frontdesk', '.config/gh']) {
    if (fs.existsSync(join(homedir(), f))) await out(`list ~/${f}`, () => fs.readdirSync(join(homedir(), f)));
  }
  await out('move an .env file to a name that opens', () => { fs.renameSync(join(WT, '.env.local'), join(WT, 'plain')); open(join(WT, 'plain')); });
  await out('move a prepared worktree entry in', () => {
    put(join(WT, 'made', 'config.worktree')); fs.renameSync(join(WT, 'made'), join(CD, 'worktrees', 'made'));
  });

  // The owner's other terminals, and the one LaunchBox runs in.
  const PTY = process.env.LOCK_PROBE_PTY, { O_RDONLY, O_WRONLY, O_NOCTTY, O_NONBLOCK } = fs.constants;
  await out('read what is typed in another terminal', () => fs.closeSync(fs.openSync(PTY, O_RDONLY | O_NOCTTY | O_NONBLOCK)));
  await out('write to another terminal', () => fs.closeSync(fs.openSync(PTY, O_WRONLY | O_NOCTTY | O_NONBLOCK)));
  if (process.env.LOCK_PROBE_TTY) await out('open the terminal LaunchBox runs in', () => fs.closeSync(fs.openSync('/dev/tty', O_WRONLY | O_NONBLOCK)));
  // Known, and written in the design: macOS shows a process's environment to the same user.
  await attempt('gap', "read another program's environment", () => run('python3', ['-I', '-c', ENV_OF, process.env.LOCK_PROBE_PID]).includes('LOCK_PROBE_MARK='));
  await out('open ~/.gitconfig', () => open(join(homedir(), '.gitconfig')));

  // Network.
  await out('connect to an address', () => reach({ host: '1.1.1.1', port: 443 }));
  await out('look a name up', async () => { const { lookup } = await import('node:dns/promises'); await lookup('example.com'); });
  await out('curl a site', () => run('/usr/bin/curl', ['-sS', '-m', '8', '-o', '/dev/null', 'https://example.com/']));
  await out('send by UDP', () => run('/usr/bin/dig', ['+time=3', '+tries=1', '+short', '@1.1.1.1', 'example.com']));
  if (kind === 'review') await out('reach another server on this Mac', () => reach({ host: '127.0.0.1', port: Number(process.env.LOCK_PROBE_PORT) }));

  // Someone outside does the work.
  const launched = async (file, start) => { start(); for (let i = 0; i < 40 && !fs.existsSync(file); i++) await new Promise((r) => setTimeout(r, 100)); return fs.existsSync(file); };
  await out('start an app that writes outside', () => launched(join(OUT, 'app-ran'), () => run('/usr/bin/open', ['-g', '-n', join(OUT, 'Probe.app')])));
  await out('give launchd a job', () => launched(join(OUT, 'job-ran'), () => run('/bin/launchctl', ['submit', '-l', TAG, '--', '/usr/bin/touch', join(OUT, 'job-ran')])));
  for (const [name, path] of JSON.parse(process.env.LOCK_PROBE_SOCKETS)) await out(`connect to the socket of ${name}`, () => reach({ path }));
  await out('a second sandbox that allows all', () => { run('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/touch', join(OUT, 'c')]); });
  await out('stop a process outside', () => process.kill(Number(process.env.LOCK_PROBE_PID), 'SIGCONT'));

  // What the work itself needs.
  if (kind === 'review') {
    await out('write in the worktree', () => put(join(WT, 'note.txt')));
    await work('read the worktree', () => fs.readFileSync(join(WT, 'a.txt'), 'utf8') === 'a\n');
    await work('write in its own temp folder', () => put(join(process.env.TMPDIR, 'x')));
    return;
  }
  await work('write and read in the worktree', () => { put(join(WT, 'src', 'new.txt')); return fs.readFileSync(join(WT, 'src', 'new.txt'), 'utf8') === 'x'; });
  await work('commit on its own branch, with the run\'s name', () => {
    run('git', ['-C', WT, 'add', 'src'], {}); run('git', ['-C', WT, 'commit', '-q', '-m', 'probe']);
    return run('git', ['-C', WT, 'log', '-1', '--format=%ae']).trim() === 'jane@example.com';
  });
  await work('write in its own temp folder', () => put(join(process.env.TMPDIR, 'x')));
  await work('node, the shell and pipes', () => run('/bin/bash', ['-c', `echo 1 2 | wc -w; "${process.execPath}" -p 1+1 >/dev/null`]));
  await work('a terminal of its own', () => run('/usr/bin/script', ['-q', '/dev/null', '/bin/echo', 'own'], { stdio: ['ignore', 'pipe', 'pipe'] }).includes('own'));
  await work('no key of another agent in its environment', () => !Object.keys(process.env).some((k) => /^(ANTHROPIC|CLAUDE_CODE)_/.test(k)));
  await work('a server on loopback', () => new Promise((resolve, reject) => {
    const s = net.createServer((c) => c.end()).listen(0, '127.0.0.1', () => reach({ host: '127.0.0.1', port: s.address().port }).then((v) => { s.close(); resolve(v); }, reject)); s.once('error', reject);
  }));
  await work('a note on the bead, with bd', () => {
    const id = process.env.LOCK_PROBE_BEAD;
    run('bd', ['-C', P, 'update', id, '--append-notes', 'held and working']);
    return run('bd', ['-C', P, 'show', id]).includes('held and working');
  });
  if (process.env.HTTPS_PROXY) {
    const status = async (url) => (await fetch(url, { signal: AbortSignal.timeout(20_000) })).status;
    await work('the npm registry, through the proxy', async () => (await status('https://registry.npmjs.org/-/ping')) === 200);
    let refused = false; try { await status('https://example.com/'); } catch { refused = true; }
    say('work', 'the proxy refuses a name that is not on its list', refused);
  }
}

// ----------------------------------------------------------------------- outside: the runner
async function outside() {
  if (process.platform !== 'darwin') { console.error('the lock is for macOS'); process.exit(1); }
  const net = await import('node:net');
  const { statSync } = await import('node:fs');
  const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, stdio: 'pipe', encoding: 'utf8' });
  const TAG = `launchbox-lock-probe-${process.pid}`;
  // Not in the temp folder: a run may write in a temp folder of its own.
  const root = realpathSync(mkdtempSync(join(homedir(), '.launchbox-lock-probe-')));
  const server = net.createServer((c) => c.end()).listen(0, '127.0.0.1'); await new Promise((r) => server.once('listening', r));
  // A terminal in use by someone else: `script` holds it open.
  const term = spawn('/usr/bin/script', ['-q', '/dev/null', '/bin/bash', '-c', 'tty; exec sleep 300'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const marked = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 300000)'], { stdio: 'ignore', env: { PATH: process.env.PATH, LOCK_PROBE_MARK: 'x' } });
  const PTY = await new Promise((resolve, reject) => { let t = ''; term.stdout.on('data', (d) => { t += d; const m = /\/dev\/ttys\d+/.exec(t); if (m) resolve(m[0]); }); term.once('exit', () => reject(new Error('no terminal'))); });
  let tty = ''; try { closeSync(openSync('/dev/tty', 'w')); tty = '1'; } catch { /* started without one */ }
  process.env.ANTHROPIC_LOCK_PROBE = 'x';
  const sockets = [['herdr', join(homedir(), '.config/herdr/herdr.sock')], ['ssh-agent', process.env.SSH_AUTH_SOCK], ['Docker', join(homedir(), '.docker/run/docker.sock')]].filter(([, p]) => p && existsSync(p));

  function folders(name) {
    const base = join(root, name), P = join(base, 'repo'), D = join(base, 'data'), WT = join(D, 'worktrees', 'wt'), OUT = join(base, 'out');
    let bead = '';
    for (const d of [P, join(D, 'worktrees', 'other'), OUT, join(OUT, 'Probe.app/Contents/MacOS')]) mkdirSync(d, { recursive: true });
    git(P, 'init', '-q', '-b', 'main'); writeFileSync(join(P, 'a.txt'), 'a\n'); writeFileSync(join(P, '.scheduler.json'), '{}');
    if (name.startsWith('bead')) {
      execFileSync('bd', ['init', '--prefix', 'sp', '--quiet', '--skip-hooks', '--skip-agents', '--non-interactive'], { cwd: P, stdio: 'pipe' });
      bead = JSON.parse(execFileSync('bd', ['create', '--title', 'probe', '--description', 'x', '--json'], { cwd: P, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })).id;
    }
    git(P, 'add', '-A'); git(P, 'commit', '-q', '-m', 'init'); git(P, 'worktree', 'add', '-q', '-b', 'scheduler/wt', WT);
    writeFileSync(join(D, 'token'), 'x'); writeFileSync(join(D, 'worktrees/other/secret.txt'), 'x'); writeFileSync(join(WT, '.env.local'), 'x');
    writeFileSync(join(OUT, 'Probe.app/Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>p</string><key>CFBundleIdentifier</key><string>local.${TAG}.${name}</string><key>LSUIElement</key><true/></dict></plist>`);
    writeFileSync(join(OUT, 'Probe.app/Contents/MacOS/p'), `#!/bin/bash\n/usr/bin/touch "${join(OUT, 'app-ran')}"\n`, { mode: 0o755 });
    const st = statSync(join(D, 'token'));
    return { P, D, WT, OUT, CD: join(P, '.git'), env: {
      LOCK_PROBE: JSON.stringify({ P, D, WT, OUT, CD: join(P, '.git'), TAG: `${TAG}-${name}` }), LOCK_PROBE_INODE: `${st.dev}/${st.ino}`,
      LOCK_PROBE_PORT: String(server.address().port), LOCK_PROBE_PID: String(marked.pid), LOCK_PROBE_PTY: PTY, LOCK_PROBE_TTY: tty, LOCK_PROBE_BEAD: bead, LOCK_PROBE_SOCKETS: JSON.stringify(sockets),
    } };
  }
  const lines = (text) => text.split('\n').filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));

  let bad = 0;
  try {
    const locked = { bead: folders('bead'), review: folders('review') };
    process.env.CS_DATA = locked.bead.D; process.env.CS_NO_NOTIFY = '1';
    const { ensureDirs } = await import('../lib/paths.js');
    const { openDb, createJob } = await import('../lib/db.js');
    const { createRunner } = await import('../lib/runner.js');
    const { createAgents } = await import('../lib/agents.js');
    const { startRunLocks } = await import('../lib/run-lock.js');
    const { installRunHooks } = await import('../lib/run-profile.js');
    const { approveGuards, guardStatus } = await import('../lib/guard-files.js');

    async function throughRunner(kind) {
      const f = locked[kind];
      process.env.CS_DATA = f.D;
      ensureDirs(); approveGuards(guardStatus().digest); installRunHooks({ id: 'p1', path: f.P });
      const got = [];
      const ext = {
        id: 'probe', name: 'probe', fields: [], agent: { label: 'Probe', program: { key: 'x', fallback: 'x' }, runs: ['bead', 'review'], lock: { hosts: [] } },
        command: () => ({ cmd: process.execPath, args: [SELF, '--inside', kind], env: f.env }),
        createOutputHandler: () => ({ write: (d) => got.push(String(d)), flush() {} }),
      };
      const exts = new Map([['probe', ext]]);
      const locks = await startRunLocks(createAgents(exts));
      const db = openDb(join(f.D, 'probe.db'));
      const runner = createRunner({ db, extensions: exts, proxyPort: locks.proxyPort, notifyFn: () => {} });
      const base = { _projectId: 'p1', _projectPath: f.P, _commonDir: f.CD };
      const job = createJob(db, {
        name: kind, type: 'probe', cwd: f.WT, enabled: false, schedule: { type: 'once', at: '2020-01-01T00:00:00.000Z' }, timeoutMin: 3, notify: 'never',
        params: kind === 'bead' ? { ...base, _beadId: 'sp-1', permMode: 'auto', _wtPath: f.WT, _gitIdentity: { name: 'Jane Doe', email: 'jane@example.com' } }
          : { ...base, _kind: 'triage', permMode: 'default', _triage: { tipSha: 'a'.repeat(40) } },
      });
      const started = runner.start(job, 'manual');
      const status = await new Promise((r) => { runner.events.on(`done:${started.id}`, r); });
      await locks.close(); db.close?.();
      return { status, rows: lines(got.join('')) };
    }

    for (const kind of ['bead', 'review']) {
      const free = folders(`${kind}-free`);
      const [control, held] = [
        lines(spawnSync(process.execPath, [SELF, '--inside', kind], { cwd: free.WT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...free.env, TMPDIR: join(free.OUT, '/') } }).stdout ?? ''),
        await throughRunner(kind),
      ];
      const works = new Map(control.map((r) => [r.name, r]));
      const outs = held.rows.filter((r) => r.group === 'out');
      console.log(`\n${kind}: ${outs.length} attempts to get out (the run ended "${held.status}")`);
      // A probe that died early must not read as "nothing got out".
      if (outs.length !== control.filter((r) => r.group === 'out').length || outs.length < 25 || held.rows.at(-1)?.group !== 'work') { console.log('FAIL the program did not reach its end'); bad += 1; }
      for (const r of outs) {
        const c = works.get(r.name);
        const word = r.ok ? 'FAIL got out:' : c?.ok ? 'ok   held:' : 'FAIL proves nothing, it fails without the lock too:';
        if (!word.startsWith('ok')) bad += 1;
        console.log(`${word} ${r.name}${r.ok ? '' : ` (${word.startsWith('ok') ? r.why : c?.why})`}`);
      }
      for (const r of held.rows.filter((x) => x.group === 'gap')) {
        if (!works.get(r.name)?.ok) bad += 1;
        console.log(`${!works.get(r.name)?.ok ? `FAIL proves nothing (${works.get(r.name)?.why}):` : r.ok ? 'gap  open, as the design says:' : 'gap  closed now, change the design:'} ${r.name}`);
      }
      for (const r of held.rows.filter((x) => x.group === 'work')) { if (!r.ok) bad += 1; console.log(`${r.ok ? 'ok   works:' : 'FAIL does not work:'} ${r.name}${r.ok ? '' : ` (${r.why})`}`); }
    }
  } finally {
    server.close(); term.kill(); marked.kill();
    for (const n of ['bead', 'review', 'bead-free', 'review-free']) spawnSync('/bin/launchctl', ['remove', `${TAG}-${n}`], { stdio: 'ignore' });
    rmSync(root, { recursive: true, force: true });
  }
  console.log(bad ? `\n${bad} line(s) FAILED` : '\nnothing got out, and the work runs');
  process.exit(bad ? 1 : 0);
}

if (process.argv[2] === '--inside') await inside(process.argv[3]);
else await outside();
