// LaunchBox's own lock: who is held, what is refused, and the way out. That macOS really holds a run
// is proven live by tools/lock-probe.mjs; it cannot run in here, because a bead's own gates run
// inside a sandbox and macOS starts none inside another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tmpData, tmpDir, fakeSpawn, validJob, extensions, agents } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { openDb, createJob, updateJob, getJob, getRun } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createAgents } from '../lib/agents.js';
import { approveGuards, guardStatus } from '../lib/guard-files.js';
import { installRunHooks, runSettings, triageSettings } from '../lib/run-profile.js';
import { startRunProxy } from '../lib/run-proxy.js';
import { lockHosts, lockLimits, lockProfile, lockRun, startRunLocks, unattendedKind } from '../lib/run-lock.js';

const TOOL = process.execPath; // stands for sandbox-exec: any file that is there
const SHA = 'a'.repeat(40);

function world() {
  tmpData(); ensureDirs();
  const wt = realpathSync(tmpDir('cs-lock-'));
  installRunHooks({ id: 'p1', path: wt });
  approveGuards(guardStatus().digest);
  const base = { _projectId: 'p1', _projectPath: '/repo', _commonDir: '/repo/.git' };
  return {
    wt,
    bead: { id: 'j1', cwd: wt, params: { ...base, _beadId: 'sp-1', permMode: 'auto', _wtPath: wt } },
    review: { id: 'j2', cwd: wt, params: { ...base, _kind: 'triage', _triage: { tipSha: SHA } } },
  };
}
const held = (more = {}) => ({ id: 'other', agent: { label: 'Other', program: { key: 'x', fallback: 'x' }, runs: ['bead', 'review'], lock: { hosts: ['model.example.com'], write: ['/state'] }, ...more } });
const spec = { cmd: process.execPath, args: ['-e', '1'], env: { OTHER_KEY: 'k', HTTPS_PROXY: 'http://elsewhere.example.com' } };
const lock = (job, ext, more = {}) => lockRun({ job, ext, spec, proxyPort: () => 4242, lockTool: TOOL, ...more });

test('an ordinary job, and Claude on a bead, start exactly as their extension said', () => {
  const w = world();
  assert.equal(lock({ params: { prompt: 'x' } }, { id: 'command' }), spec);
  assert.equal(lock({ params: undefined }, { id: 'command' }), spec);
  assert.equal(lock(w.bead, extensions.get('claude')), spec);
  assert.equal(lock(w.review, extensions.get('claude')), spec);
  assert.deepEqual([unattendedKind(w.bead.params), unattendedKind(w.review.params), unattendedKind({})], ['bead', 'review', null]);
});

test('a bead or a review is refused for a program with no lock, whatever its row says', () => {
  const w = world();
  for (const ext of [extensions.get('command'), { id: 'x', agent: { runs: ['bead', 'review'] } }, { id: 'x', agent: { runs: [], lock: 'own' } }]) {
    for (const job of [w.bead, w.review]) assert.throws(() => lock(job, ext), /has no lock for an unattended/);
  }
});

test('the runner does not start a bead whose program has no lock', () => {
  const w = world();
  const db = openDb(join(process.env.CS_DATA, 'test.db'));
  const spawnFn = fakeSpawn();
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {} });
  const job = createJob(db, validJob({ type: 'command', command: 'echo hi' }));
  updateJob(db, job.id, { ...getJob(db, job.id), params: { command: 'echo hi', ...w.bead.params } });
  const run = runner.start(getJob(db, job.id), 'manual');
  assert.equal(spawnFn.calls.length, 0);
  assert.equal(getRun(db, run.id).status, 'fail');
});

test('a held run is started by the lock, with its own temp folder, the run\'s env and the proxy as the way out', () => {
  const w = world();
  const r = lock(w.bead, held());
  assert.equal(r.cmd, TOOL);
  assert.deepEqual([r.args[0], ...r.args.slice(2)], ['-p', process.execPath, '-e', '1']);
  assert.equal(r.envMode, 'replace');
  assert.equal(r.env.HTTPS_PROXY, 'http://127.0.0.1:4242', 'the extension cannot point it elsewhere');
  assert.equal(r.env.OTHER_KEY, 'k');
  assert.equal(r.env.BEADS_ACTOR, 'launchbox-run');
  assert.ok(r.env.GIT_CONFIG_GLOBAL.endsWith('j1.gitconfig'));
  assert.ok(existsSync(r.env.TMPDIR));
  assert.ok(r.args[1].includes(`(subpath "${r.env.TMPDIR.slice(0, -1)}")`));
  r.cleanup();
  assert.equal(existsSync(r.env.TMPDIR), false);
});

test("a held run gets its own agent's variables and not Claude's; Claude keeps its own", (t) => {
  const w = world();
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_X: 'c', OTHER_TOKEN: 'o' });
  t.after(() => { for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_X', 'OTHER_TOKEN']) delete process.env[k]; });
  const names = (env) => ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_X', 'OTHER_TOKEN'].filter((k) => k in env);
  for (const job of [w.bead, w.review]) {
    const r = lock(job, held({ env: ['OTHER_'] }));
    r.cleanup();
    assert.deepEqual(names(r.env), ['OTHER_TOKEN']);
    const c = extensions.get('claude').command({ ...job, params: { model: 'default', prompt: 'p', ...job.params } }, { setting: (k, d) => d });
    assert.deepEqual(names(c.env), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_X']);
  }
});

test('a bead run that names no bead is refused, for Claude too', () => {
  const w = world();
  for (const _beadId of ['', null, 7]) assert.throws(() => lock({ ...w.bead, params: { ...w.bead.params, _beadId } }, extensions.get('claude')), /names no bead/);
});

test('a held run does not start without the lock tool, the proxy, the approved limits or its program', () => {
  const w = world();
  assert.throws(() => lock(w.bead, held(), { lockTool: '/no/sandbox-exec' }), /is missing/);
  assert.throws(() => lock(w.bead, held(), { proxyPort: () => null }), /way out .* is not running/);
  assert.throws(() => lockRun({ job: w.bead, ext: held(), spec: { cmd: 'no-such-agent', args: [] }, proxyPort: () => 1, lockTool: TOOL }), { code: 'ENOENT' });
  assert.throws(() => lock({ ...w.review, params: { ...w.review.params, _triage: {} } }, held()), /no tipSha/);
  tmpData(); ensureDirs(); installRunHooks({ id: 'p1', path: w.wt });
  for (const job of [w.bead, w.review]) assert.throws(() => lock(job, held()), /limits have never been approved/);
});

test('the folders are the ones Claude gets for the same run', () => {
  const dirs = { permMode: 'auto', cwd: '/wt', wtPath: '/wt', projectPath: '/repo', commonDir: '/repo/.git', dataDir: '/data', beadId: 'sp-1' };
  const claude = runSettings(dirs).sandbox.filesystem;
  const bead = lockLimits({ kind: 'bead', dirs, agentLock: { write: ['/state'] }, tmp: '/tmp/x', proxyPort: 1 });
  assert.deepEqual(bead.allowWrite, ['/wt', '/wt', ...claude.allowWrite, '/state', '/tmp/x']);
  assert.deepEqual(bead.denyWrite, claude.denyWrite);
  for (const p of [...claude.denyRead, join(homedir(), '.gitconfig')]) assert.ok(bead.denyRead.includes(p), p);
  assert.equal(bead.loopback, true);
  const review = lockLimits({ kind: 'review', dirs, agentLock: {}, tmp: '/tmp/x', proxyPort: 1 });
  assert.deepEqual(review.allowWrite, ['/tmp/x']);
  assert.deepEqual(review.denyWrite, triageSettings(dirs).sandbox.filesystem.denyWrite);
  assert.deepEqual([review.loopback, review.allowRead], [false, ['/wt']]);
  assert.deepEqual([lockHosts('bead', { hosts: ['m.example.com'] }), lockHosts('review', { hosts: ['m.example.com'] })], [['registry.npmjs.org', 'm.example.com'], ['m.example.com']]);
});

test('the profile starts from "deny", and a path or a service name cannot add a rule of its own', () => {
  const ok = { allowWrite: ['/wt'], denyWrite: ['/wt/.claude'], denyRead: ['/data'], allowRead: [], loopback: false, proxyPort: 4242 };
  const text = lockProfile(ok);
  assert.match(text, /^\(version 1\)\n\(deny default\)/);
  assert.match(text, /\(allow network-outbound \(remote ip "localhost:4242"\)\)$/);
  assert.match(text, /\(deny file-read\* file-write\* file-ioctl \(regex #"\^\/dev\/\(tty\|cu\)"\)\)\n\(allow [^\n]*extension "com\.apple\.sandbox\.pty"/);
  assert.doesNotMatch(text, /launchservices|appleevent|unix-socket|securityd/);
  for (const bad of ['/wt")(allow default)("', '/a\\b', '/a\nb', 'relative']) {
    for (const k of ['allowWrite', 'denyWrite', 'denyRead', 'allowRead']) assert.throws(() => lockProfile({ ...ok, [k]: [bad] }), /refuses the path/, `${k} ${bad}`);
  }
  assert.throws(() => lockProfile({ ...ok, mach: ['x")(allow default)("'] }), /refuses the service/);
  for (const proxyPort of [null, 0, 70000, '*']) assert.throws(() => lockProfile({ ...ok, proxyPort }), /no proxy port/);
});

test('the proxy passes only HTTPS to a listed name, and starts only for an agent that LaunchBox holds', async (t) => {
  const site = createServer((c) => c.end('hello')).listen(0, '127.0.0.1');
  await new Promise((r) => site.once('listening', r));
  const asked = [];
  const proxy = await startRunProxy({ hosts: ['ok.example.com'], connect: (o) => { asked.push(o); return connect({ host: '127.0.0.1', port: site.address().port }); } });
  t.after(async () => { await proxy.close(); site.close(); });
  const say = (text) => new Promise((resolve, reject) => {
    const s = connect({ host: '127.0.0.1', port: proxy.port }); let got = '';
    s.on('data', (d) => { got += d; }); s.on('close', () => resolve(got)); s.on('error', reject); s.write(text);
  });
  assert.match(await say('CONNECT ok.example.com:443 HTTP/1.1\r\n\r\n'), /^HTTP\/1\.1 200 .*hello$/s);
  assert.deepEqual(asked, [{ host: 'ok.example.com', port: 443 }]);
  for (const line of ['CONNECT ok.example.com:22', 'CONNECT other.example.com:443', 'CONNECT ok.example.com.evil.example.org:443', 'CONNECT x@ok.example.com:443', 'CONNECT 1.1.1.1:443', 'GET http://ok.example.com/']) {
    assert.match(await say(`${line} HTTP/1.1\r\nhost: ok.example.com\r\nconnection: close\r\n\r\n`), /^HTTP\/1\.1 403 /, line);
  }
  assert.equal(asked.length, 1);
  for (const h of ['1.1.1.1', 'localhost', '*.example.com', 'A.example.com', '']) await assert.rejects(startRunProxy({ hosts: [h] }), /not a host name/, h);

  const none = await startRunLocks(agents);
  assert.equal(none.proxyPort('claude', 'bead'), null);
  const some = await startRunLocks(createAgents(new Map([['other', held()]])));
  t.after(() => some.close());
  assert.ok(some.proxyPort('other', 'bead') > 0);
  assert.notEqual(some.proxyPort('other', 'bead'), some.proxyPort('other', 'review'));
});
