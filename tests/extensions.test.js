import test from 'node:test';
import assert from 'node:assert/strict';
import { loadExtensions, manifest, validateFields } from '../lib/extensions.js';
import template from '../extensions/_template/index.js';
import { extensions, tmpData, tmpDir } from './helpers.js';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdirSync, existsSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dataDir } from '../lib/paths.js';
import { join } from 'node:path';
import { resumeShellCommand } from '../extensions/claude/index.js';
import { runHooksDir, installRunHooks } from '../lib/run-profile.js';
import { approveGuards, guardStatus } from '../lib/guard-files.js';

// A fresh data dir with project p1's trusted hooks in it, as activation leaves it.
function beadData() {
  tmpData();
  installRunHooks({ id: 'p1', path: tmpDir('cs-repo-') });
  approveGuards(guardStatus().digest);
}

// A fresh data dir in which the owner has approved LaunchBox's limits: a reviewer run needs that too.
function sealedData() {
  const dir = tmpData();
  approveGuards(guardStatus().digest);
  return dir;
}

// What materialise (lib/projects.js) puts on a bead job's params.
const BEAD = {
  _beadId: 'sp-1', _projectId: 'p1', _projectPath: '/repo', _commonDir: '/repo/.git', _gates: 'npm test',
  _gitIdentity: { name: 'Jane Doe', email: 'jane@example.com' },
};

test('loadExtensions loads command+claude, skips _template', async () => {
  const exts = await loadExtensions();
  assert.deepEqual([...exts.keys()].sort(), ['claude', 'command']);
  assert.ok(!exts.has('my-agent'));
  const claude = exts.get('claude');
  assert.equal(typeof claude.command, 'function');
  assert.equal(typeof claude.createOutputHandler, 'function');
  assert.equal(claude.concurrency.settingKey, 'maxConcurrent');
});

test('manifest is JSON-safe: no functions, runActions reduced to metadata', async () => {
  const exts = await loadExtensions();
  const m = manifest(exts);
  assert.equal(JSON.parse(JSON.stringify(m)).length, m.length); // serializable
  const claude = m.find((e) => e.id === 'claude');
  assert.ok(Array.isArray(claude.fields) && claude.fields.length);
  assert.deepEqual(Object.keys(claude.runActions[0]).sort(), ['id', 'label', 'requiresRunMeta']);
  for (const e of m) for (const v of Object.values(e)) assert.notEqual(typeof v, 'function');
});

test('_template stays a valid extension shape', () => {
  assert.equal(typeof template.command, 'function');
  assert.ok(template.id && template.name && Array.isArray(template.fields));
  const spec = template.command({ params: { task: 'hello' } }, { setting: (k, d) => d });
  assert.equal(spec.cmd, 'my-agent');
  assert.deepEqual(spec.args, ['hello']);
});

test('validateFields: required, defaults, select options, number ranges, unknown keys dropped', () => {
  const fields = [
    { key: 'a', type: 'text', label: 'A', required: true },
    { key: 'b', type: 'select', options: [{ value: 'x' }, { value: 'y' }], default: 'x' },
    { key: 'n', type: 'number', min: 1, max: 5, default: 2 },
    { key: 'c', type: 'checkbox' },
  ];
  let r = validateFields(fields, { a: 'hi', junk: 1 });
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.params, { a: 'hi', b: 'x', n: 2, c: false });

  r = validateFields(fields, {});
  assert.ok(r.errors.some((e) => /A required/.test(e)));

  r = validateFields(fields, { a: 'hi', b: 'z' });
  assert.ok(r.errors.some((e) => e.includes('invalid b')));

  r = validateFields(fields, { a: 'hi', n: 9 });
  assert.ok(r.errors.some((e) => e.includes('n must be')));
  r = validateFields(fields, { a: 'hi', n: 1.5 });
  assert.ok(r.errors.length);

  r = validateFields([{ key: 'w', type: 'wat' }], { w: 1 });
  assert.ok(r.errors.some((e) => e.includes('unknown field type')));
});

// claude-scheduler-9u2: a bead run's QA slot reaches the agent's processes as
// CS_INSTANCE, so its qa:v2 sandboxes bind that instance's ports.
// Only a bead run is given a slot (lib/projects.js materialise), so from 3xc.2 on
// CS_INSTANCE is part of the bead env.
test('claude command exports _qaInstance as CS_INSTANCE, and only when set', async () => {
  beadData();
  const claude = (await loadExtensions()).get('claude');
  const setting = (k, d) => d;
  const base = { prompt: 'x', model: 'default', permMode: 'default' };
  const bead = { ...base, ...BEAD };
  assert.equal(claude.command({ id: 'j1', cwd: '/tmp', params: { ...bead, _qaInstance: 2 } }, { setting }).env.CS_INSTANCE, '2');
  assert.equal(claude.command({ id: 'j1', cwd: '/tmp', params: { ...bead, _qaInstance: 0 } }, { setting }).env.CS_INSTANCE, '0');
  assert.equal('CS_INSTANCE' in claude.command({ id: 'j1', cwd: '/tmp', params: bead }, { setting }).env, false, 'no slot, no CS_INSTANCE');
  assert.equal(claude.command({ params: base }, { setting }).env, undefined, 'a manual job gets no slot');
});

// claude-scheduler-3xc.1: an unattended bead run must not load the repo's own
// .claude/settings*.json hooks or .mcp.json servers (nor user-scope ones).
test('a bead run is --restricted with an explicit tool list and no MCP; a manual job is unchanged', async () => {
  beadData(); // a bead run writes its gitconfig under CS_DATA, never ~/.launchbox
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const base = { prompt: 'p', model: 'default', permMode: 'acceptEdits', extraArgs: '' };
  const bead = claude.command({ id: 'j1', cwd: '/tmp', params: { ...base, ...BEAD } }, { setting }).args;
  assert.ok(bead.includes('--restricted'), 'no user, project or local settings for unattended work');
  assert.ok(bead.includes('--strict-mcp-config'), 'no MCP servers');
  assert.ok(bead[bead.indexOf('--tools') + 1].split(' ').includes('Bash'), '--restricted drops Bash unless named');
  const manual = claude.command({ id: 'j2', cwd: '/tmp', params: base }, { setting }).args;
  assert.equal(manual.includes('--restricted'), false, 'a human-approved job keeps its project settings');
});

// claude-scheduler-3xc.1: extraArgs is how a bypass flag would get back in, so a
// bead run drops it; a manual job still passes it through.
test('a bead run ignores extraArgs; a manual job still passes them', () => {
  beadData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const base = { prompt: 'p', model: 'default', permMode: 'acceptEdits', extraArgs: '--max-turns 9' };
  const bead = claude.command({ id: 'j1', cwd: '/tmp', params: { ...base, ...BEAD } }, { setting }).args;
  assert.equal(bead.includes('--max-turns'), false, 'a bead run must not take extraArgs');
  assert.equal(bead.includes('9'), false, 'a bead run must not take extraArgs');
  const manual = claude.command({ id: 'j2', cwd: '/tmp', params: base }, { setting }).args;
  assert.deepEqual(manual.slice(manual.indexOf('--max-turns'), manual.indexOf('--max-turns') + 2), ['--max-turns', '9'], 'a manual job keeps its extraArgs');
});

// claude-scheduler-3xc.2: the bypass flag is gone for unattended work. Every mode
// is an explicit --permission-mode (a dropped --restricted must not inherit the
// user's defaultMode) inside the OS sandbox.
test('a bead run never gets --dangerously-skip-permissions, whatever its permMode', () => {
  beadData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const want = { default: 'dontAsk', acceptEdits: 'acceptEdits', auto: 'acceptEdits' };
  for (const [permMode, mode] of Object.entries(want)) {
    const spec = claude.command({ id: `j-${permMode}`, cwd: '/tmp', params: { prompt: 'p', model: 'default', permMode,
      _beadId: 'sp-1', _projectId: 'p1', _projectPath: '/repo', _commonDir: '/repo/.git', _gates: 'npm test',
      _gitIdentity: { name: 'Jane Doe', email: 'jane@example.com' } } }, { setting });
    assert.equal(spec.args.includes('--dangerously-skip-permissions'), false, permMode);
    assert.equal(spec.args[spec.args.indexOf('--permission-mode') + 1], mode, permMode);
    assert.equal(spec.args.includes('--permission-prompts'), mode !== 'dontAsk', `${permMode}: nobody answers prompts`);
    assert.equal(JSON.parse(spec.args[spec.args.indexOf('--settings') + 1]).sandbox.enabled, true);
    assert.ok(spec.args.slice(spec.args.indexOf('--allowedTools') + 1).includes("Bash(bd -C '/repo' show sp-1)"), permMode);
    assert.equal(spec.envMode, 'replace');
    assert.equal(spec.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(spec.env.GIT_CONFIG_COUNT, '1');
    assert.equal(spec.env.GIT_CONFIG_KEY_0, 'core.hooksPath');
    assert.equal(spec.env.GIT_CONFIG_VALUE_0, runHooksDir('p1'));
    assert.match(readFileSync(spec.env.GIT_CONFIG_GLOBAL, 'utf8'), /jane@example\.com/);
  }
});

test('a manual job keeps its permission mode and the bypass it was approved with', () => {
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const args = claude.command({ id: 'j', params: { prompt: 'p', model: 'default', permMode: 'auto', extraArgs: '' } }, { setting }).args;
  assert.ok(args.includes('--dangerously-skip-permissions'), 'a human-created auto job is unchanged by 3xc.2');
  assert.equal(args.includes('--settings'), false);
});

test('a bead run missing its project path or git common dir is refused, not run unconfined', () => {
  beadData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const base = { prompt: 'p', model: 'default', permMode: 'auto', ...BEAD };
  assert.throws(() => claude.command({ id: 'j', cwd: '/tmp', params: { ...base, _commonDir: undefined } }, { setting }), /_commonDir/);
  assert.throws(() => claude.command({ id: 'j', cwd: '/tmp', params: { ...base, _projectPath: '' } }, { setting }), /_projectPath/);
});

test('a bead run of a project with no trusted hooks is refused: git would run no leak-check at all', () => {
  tmpData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  assert.throws(() => claude.command({ id: 'j', cwd: '/tmp', params: { prompt: 'p', model: 'default', permMode: 'auto', ...BEAD } }, { setting }),
    /no trusted run hooks; pause and re-activate/);
});

// Review M6: a GIT_* var in the daemon's env would undo the run's git vars.
test('a bead run drops every GIT_* var the daemon has before setting its own', () => {
  beadData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  process.env.GIT_DIR = '/elsewhere/.git';
  process.env.GIT_CONFIG_PARAMETERS = "'core.hooksPath'='/x'";
  try {
    const { env } = claude.command({ id: 'j', cwd: '/tmp', params: { prompt: 'p', model: 'default', permMode: 'auto', ...BEAD } }, { setting });
    assert.equal('GIT_DIR' in env, false);
    assert.equal('GIT_CONFIG_PARAMETERS' in env, false);
    assert.equal(env.GIT_CONFIG_KEY_0, 'core.hooksPath');
  } finally {
    delete process.env.GIT_DIR;
    delete process.env.GIT_CONFIG_PARAMETERS;
  }
});

test('a bead run forwards _wtPath to runSettings when set, and falls back to job.cwd when absent', () => {
  beadData();
  const claude = extensions.get('claude');
  const setting = (k, d) => d;
  const nested = claude.command({
    id: 'j-wt', cwd: '/wt/packages/app',
    params: { prompt: 'p', model: 'default', permMode: 'auto', ...BEAD, _wtPath: '/wt' },
  }, { setting });
  const nestedSettings = JSON.parse(nested.args[nested.args.indexOf('--settings') + 1]);
  assert.ok(nestedSettings.permissions.deny.includes('Edit(//wt/.scheduler.json)'));
  assert.ok(nestedSettings.sandbox.filesystem.denyWrite.includes('/wt/.git'));
  assert.ok(nestedSettings.sandbox.filesystem.denyWrite.includes('/wt/packages/app/.git'));

  const fallback = claude.command({
    id: 'j-fb', cwd: '/wt-fb',
    params: { prompt: 'p', model: 'default', permMode: 'auto', ...BEAD },
  }, { setting });
  const fbSettings = JSON.parse(fallback.args[fallback.args.indexOf('--settings') + 1]);
  assert.ok(fbSettings.sandbox.filesystem.denyWrite.includes('/wt-fb/.git'));
});

test('resume: a cwd holding $(...) is a path, never a command', () => {
  const root = tmpDir('cs-resume-');
  const dir = join(root, 'x$(touch pwned)');
  mkdirSync(dir);
  const cmd = resumeShellCommand(dir, '/usr/bin/true', 'abc-123');
  execFileSync('/bin/zsh', ['-c', cmd], { cwd: root });
  assert.equal(existsSync(join(root, 'pwned')), false, 'the substitution must not run');
});

test('resume: a cwd that is not a directory is refused', () => {
  assert.throws(() => resumeShellCommand('/nonexistent/x', 'claude', 'abc'), /not an existing directory/);
});

// ---- merge triage: the read-only reviewer run kind ----
const TIP = 'a'.repeat(40);
function triageJob(over = {}, paramsOver = {}) {
  const cwd = over.cwd ?? tmpDir('cs-triage-wt-');
  return {
    id: 'tj', cwd,
    params: { prompt: 'review', model: 'haiku', permMode: 'default', _kind: 'triage', _projectId: 'p1',
      _projectPath: '/repo', _commonDir: '/repo/.git', _triage: { tipSha: TIP }, ...paramsOver },
    ...over,
  };
}
const triageSetting = (k, d) => d;
const flagValue = (args, flag) => args[args.indexOf(flag) + 1];

test("a triage run gets Read, Glob and Grep only, under dontAsk, restricted, with no MCP", () => {
  sealedData();
  const claude = extensions.get('claude');
  const { args, envMode } = claude.command(triageJob(), { setting: triageSetting });
  assert.ok(args.includes('--restricted'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(flagValue(args, '--tools'), 'Read Glob Grep');
  assert.equal(flagValue(args, '--permission-mode'), 'dontAsk');
  assert.equal(args.includes('--dangerously-skip-permissions'), false);
  assert.equal(args.includes('--permission-prompts'), false);
  assert.equal(envMode, 'replace');
});

test("a triage run may read only inside its worktree", () => {
  sealedData();
  const claude = extensions.get('claude');
  const job = triageJob();
  const { args } = claude.command(job, { setting: triageSetting });
  const allowed = args.slice(args.indexOf('--allowedTools') + 1);
  const real = realpathSync(job.cwd);
  const want = [...new Set([job.cwd, real])].map((v) => `Read(/${v}/**)`);
  assert.deepEqual(allowed, want);
  for (const bare of ['Read', 'Glob', 'Grep']) assert.equal(allowed.includes(bare), false, bare);
});

test("a triage run's sandbox allows no writes and no network, and denies the data dir and ~/.frontdesk", () => {
  sealedData();
  const claude = extensions.get('claude');
  const job = triageJob();
  const { args } = claude.command(job, { setting: triageSetting });
  const s = JSON.parse(flagValue(args, '--settings'));
  assert.equal(s.sandbox.enabled, true);
  assert.equal(s.sandbox.autoAllowBashIfSandboxed, false);
  assert.equal(s.sandbox.allowUnsandboxedCommands, false);
  assert.deepEqual(s.sandbox.network, { allowedDomains: [], allowLocalBinding: false });
  assert.deepEqual(s.sandbox.filesystem.allowWrite, []);
  assert.equal('allowRead' in s.sandbox.filesystem, false);
  for (const p of [job.cwd, '/repo', '/repo/.git']) assert.ok(s.sandbox.filesystem.denyWrite.includes(p), p);
  assert.ok(s.sandbox.filesystem.denyRead.includes(dataDir()));
  assert.ok(s.sandbox.filesystem.denyRead.includes(join(homedir(), '.frontdesk')));
  for (const t of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']) assert.ok(s.permissions.deny.includes(t), t);
  assert.equal(new Set(s.permissions.deny).size, s.permissions.deny.length, 'no duplicate rules');
});

test("a triage job missing its project path or tip throws instead of running unconfined", () => {
  sealedData();
  const claude = extensions.get('claude');
  assert.throws(() => claude.command(triageJob({}, { _projectPath: '' }), { setting: triageSetting }), /_projectPath/);
  assert.throws(() => claude.command(triageJob({}, { _commonDir: undefined }), { setting: triageSetting }), /_commonDir/);
  assert.throws(() => claude.command(triageJob({}, { _projectId: undefined }), { setting: triageSetting }), /_projectId/);
  assert.throws(() => claude.command(triageJob({}, { _triage: {} }), { setting: triageSetting }), /tipSha/);
  assert.throws(() => claude.command(triageJob({}, { _triage: undefined }), { setting: triageSetting }), /tipSha/);
  assert.throws(() => claude.command(triageJob({ cwd: '' }), { setting: triageSetting }), /cwd/);
});

test("a job marked triage that also names a bead throws", () => {
  sealedData();
  const claude = extensions.get('claude');
  assert.throws(() => claude.command(triageJob({}, { _beadId: 'sp-1' }), { setting: triageSetting }), /_beadId/);
  assert.throws(() => claude.command(triageJob({}, { _beadId: undefined }), { setting: triageSetting }), /_beadId/);
});

test("a triage job with permMode auto still gets no skip-permissions flag", () => {
  sealedData();
  const claude = extensions.get('claude');
  const { args } = claude.command(triageJob({}, { permMode: 'auto', extraArgs: '--dangerously-skip-permissions' }), { setting: triageSetting });
  assert.equal(args.includes('--dangerously-skip-permissions'), false);
  assert.equal(flagValue(args, '--permission-mode'), 'dontAsk');
});

test("a triage run under the data dir can read its worktree and nothing else there", () => {
  const data = realpathSync(sealedData());
  writeFileSync(join(data, 'token'), 'secret');
  mkdirSync(join(data, 'logs')); writeFileSync(join(data, 'logs', 'a.log'), 'x');
  mkdirSync(join(data, 'worktrees', 'mine'), { recursive: true });
  mkdirSync(join(data, 'worktrees', 'other'));
  const claude = extensions.get('claude');
  const { args } = claude.command(triageJob({ cwd: join(data, 'worktrees', 'mine') }), { setting: triageSetting });
  const deny = JSON.parse(flagValue(args, '--settings')).permissions.deny;
  for (const r of [`Read(//${data.slice(1)}/token)`, `Read(//${data.slice(1)}/logs/**)`, `Read(//${data.slice(1)}/worktrees/other/**)`]) {
    assert.ok(deny.includes(r), r);
  }
  for (const v of new Set([data, dataDir()])) {
    const b = `//${v.slice(1)}`;
    for (const r of [`Read(${b}/**)`, `Read(${b}/worktrees)`, `Read(${b}/worktrees/**)`, `Read(${b}/worktrees/mine)`, `Read(${b}/worktrees/mine/**)`]) {
      assert.equal(deny.includes(r), false, r);
    }
  }
});

test("a triage run outside the data dir keeps the whole data dir unreadable", () => {
  const data = realpathSync(sealedData());
  const claude = extensions.get('claude');
  const { args } = claude.command(triageJob(), { setting: triageSetting });
  const deny = JSON.parse(flagValue(args, '--settings')).permissions.deny;
  assert.ok(deny.includes(`Read(//${data.slice(1)}/**)`));
});

test("a reviewer is never given the data dir itself as its worktree", () => {
  const data = sealedData();
  const claude = extensions.get('claude');
  assert.throws(() => claude.command(triageJob({ cwd: data }), { setting: triageSetting }), /data dir/);
});
