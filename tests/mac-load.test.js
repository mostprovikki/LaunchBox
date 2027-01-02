// Who uses the Mac (claude-scheduler-b81): the numbers from `ps`, whose they are, the notes, and
// the one message. `ps` and herdr are made up here; the rest is the real code, up to the API.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpData, tmpDir, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createApp } from '../server.js';
import { ASK_AGAIN_MS, HEAVY_AFTER_MS, askText, createMacLoad, parsePs, programName, readClaudeSessions } from '../lib/mac-load.js';

// Two herdr tabs (100: Claude with ffmpeg below it; 200: a bare shell), a `claude -p` run inside
// the first, a Claude in another terminal, and an app.
const TREE = {
  50: [1, '/opt/homebrew/bin/herdr'], 100: [50, '-zsh'], 110: [100, 'claude'], 120: [110, '/bin/zsh'], 130: [120, 'ffmpeg'],
  140: [110, 'node'], 150: [140, 'claude'], 160: [150, 'node'], 200: [50, '-zsh'],
  300: [1, '-zsh'], 310: [300, '/x/claude/versions/2.1.358'], 400: [1, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
};
const CLAUDE = [
  { pid: 110, sessionId: 's-video', name: 'Cut the film', entrypoint: 'cli' },
  { pid: 150, sessionId: 's-run', name: 'nightly-7c', entrypoint: 'sdk-cli' },
  { pid: 310, sessionId: 's-out', name: 'Maps', entrypoint: 'cli' },
  { pid: 400, sessionId: 's-old', name: 'Gone', entrypoint: 'cli' }, // an old file: the pid is Chrome's now
];

function world(t, { cores = 10 } = {}) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const w = { db, at: 1_000_000_000, tree: structuredClone(TREE), cpu: {}, load: 3, sent: [], herdr: true, refuse: null, clock: { busy: 0, all: 0 } };
  const paneList = [{ pane_id: 'w1:p1', terminal_id: 't1', tab_id: 'a', agent: 'claude', terminal_title_stripped: 'title' },
    { pane_id: 'w1:p2', terminal_id: 't2', tab_id: 'b' }];
  const exec = async (file, args) => {
    if (file === '/bin/ps') {
      return Object.entries(w.tree).map(([pid, [ppid, cmd]]) => `${pid} ${ppid} 0:${(w.cpu[pid] ?? 0).toFixed(2)} 1000 ${cmd}`).join('\n');
    }
    if (!w.herdr) throw new Error('no herdr');
    const what = args.slice(0, 2).join(' ');
    if (what === 'agent explain') return JSON.stringify(w.screen ?? { state: 'idle', matched_rule: { id: 'live_prompt_box' }, visible_blocker: false });
    if (what === 'agent read') return w.footer ?? '';
    if (what === 'agent prompt') { w.sent.push(args); if (w.refuse) throw Object.assign(new Error('x'), w.refuse); return ''; }
    return JSON.stringify({ result: {
      'pane list': { panes: paneList }, 'tab list': { tabs: [{ tab_id: 'a', label: 'Film' }, { tab_id: 'b', label: 'Spare' }] },
      'pane process-info': { process_info: { shell_pid: args[3] === 'w1:p1' ? 100 : 200 } },
    }[what] });
  };
  const make = () => createMacLoad({ db, exec, claudeSessions: () => CLAUDE, now: () => w.at, cores, load: () => w.load, clock: () => ({ ...w.clock }) });
  w.mac = make();
  w.again = make; // LaunchBox after a restart: the same database
  /** Ten seconds in which these processes used so many seconds of CPU, and `lost` seconds by programs already gone. */
  w.pass = async (used = {}, lost = 0) => {
    w.at += 10_000;
    for (const [pid, s] of Object.entries(used)) w.cpu[pid] = (w.cpu[pid] ?? 0) + s;
    w.clock.all += cores * 10; w.clock.busy += Object.values(used).reduce((a, b) => a + b, 0) + lost;
    await w.mac.sample();
    return w.mac.snapshot();
  };
  w.heavy = async (used = { 130: 30 }) => { let m; for (let i = 0; i <= HEAVY_AFTER_MS / 10_000; i += 1) m = await w.pass(used); return m; };
  w.of = (key) => w.mac.snapshot().sessions.find((s) => s.key === key);
  return w;
}
const FILM = 'pane:w1:p1';

test('ps: days, hours, minutes, and a name with spaces', () => {
  const p = parsePs('  1 0 1-02:03:04.50 12 /sbin/launchd\n 22 1 125:06.25 7 /A B.app/x y\nnonsense\n');
  assert.deepEqual([...p], [[1, { ppid: 0, cpu: 93784.5, rss: 12288, cmd: '/sbin/launchd' }], [22, { ppid: 1, cpu: 7506.25, rss: 7168, cmd: '/A B.app/x y' }]]);
});

test('a program is called what a person calls it', () => {
  assert.deepEqual(['/Applications/Google Chrome.app/Contents/x/Helper.app/y', '(Google Chrome He)', '/usr/libexec/trustd', '-zsh', '(ffmpeg)', '/x/versions/2.1.358'].map(programName),
    ['Google Chrome', 'Google Chrome', 'macOS', 'zsh', 'ffmpeg', 'claude']);
});

test('nothing is claimed before the second look', async (t) => {
  const w = world(t);
  await w.mac.sample();
  const m = w.mac.snapshot();
  assert.deepEqual([m.ready, m.total, m.busy, m.sessions], [false, null, false, []]);
});

test('each program counts for its own session, and a run inside a tab for itself', async (t) => {
  const w = world(t);
  await w.pass();
  const m = await w.pass({ 130: 20, 110: 5, 160: 10, 310: 3, 400: 7 });
  const got = Object.fromEntries(m.sessions.map((s) => [s.key, [s.name, s.title, s.main, Math.round(s.pct), s.canAsk]]));
  assert.deepEqual(got, {
    [FILM]: ['Film', 'Cut the film', 'ffmpeg', 25, true],
    'session:s-run': ['nightly-7c', 'A run without a window', 'node', 10, false],
    'session:s-out': ['Maps', 'Outside herdr', 'claude', 3, false],
    'pane:w1:p2': ['Spare', '', 'zsh', 0, false],
  });
  assert.equal(m.sessions[0].key, FILM, 'the heaviest is first');
  assert.deepEqual(m.others.filter((o) => o.pct > 0).map((o) => [o.name, Math.round(o.pct)]), [['Google Chrome', 7]]);
  assert.equal(Math.round(m.total), 45);
});

test('work of programs that are gone is in the total, and said to be nobody\'s', async (t) => {
  const w = world(t);
  await w.pass();
  const m = await w.pass({ 130: 20 }, 30);
  assert.equal(Math.round(m.total), 50);
  assert.deepEqual([m.others[0].name, Math.round(m.others[0].pct)], ['Programs that came and went', 30]);
});

test('a pid that is used again does not count the old program\'s work', async (t) => {
  const w = world(t);
  w.cpu[130] = 50;
  await w.pass();
  w.tree[130] = [120, 'sleep']; w.cpu[130] = 0;
  await w.pass({ 130: 2 });
  assert.equal(Math.round(w.of(FILM).pct), 2, 'another program, less work');
  w.tree[130] = [120, 'ffmpeg']; w.cpu[130] = 0;
  await w.pass({ 130: 9 });
  assert.equal(Math.round(w.of(FILM).pct), 9, 'another program, more work: not 9 less 2');
  w.cpu[130] = 0;
  await w.pass({ 130: 4 });
  assert.equal(Math.round(w.of(FILM).pct), 4, 'the same program again, less work');
});

test('heavy needs a minute, and a short dip does not start the clock again', async (t) => {
  const w = world(t);
  await w.pass();
  await w.pass({ 130: 30 });
  assert.equal(w.of(FILM).heavy, false, 'ten seconds are not heavy');
  const m = await w.heavy();
  const since = w.of(FILM).heavySince;
  assert.ok(since, `heavy after a minute: ${m.sessions[0].pct}`);
  await w.pass({ 130: 10 });
  assert.equal(w.of(FILM).heavySince, since, '10% is a dip');
  await w.pass({ 130: 1 });
  assert.equal(w.of(FILM).heavy, false);
});

test('busy: by CPU, or by a long queue', async (t) => {
  const w = world(t);
  await w.pass();
  assert.equal((await w.pass({ 130: 70 })).busy, false);
  assert.equal((await w.pass({ 130: 76 })).busy, true);
  w.load = 40;
  assert.equal((await w.pass()).busy, true);
});

test('without herdr the Claude sessions are still measured', async (t) => {
  const w = world(t);
  w.herdr = false;
  await w.pass();
  await w.pass({ 130: 20 });
  assert.equal(Math.round(w.of('session:s-video').pct), 20);
});

test('a note belongs to the session of the process that left it, one for each', async (t) => {
  const w = world(t);
  const r = await w.mac.addNote({ pid: 120, text: '  video\n export\u0007 ', minutes: 30 });
  assert.deepEqual(r, { session: 'Film', text: 'video export', until: new Date(w.at + 30 * 60_000).toISOString() });
  await w.mac.addNote({ pid: 160, text: 'nightly tests', minutes: 5 });
  await w.mac.addNote({ pid: 120, text: 'second try', minutes: 10 });
  await w.pass();
  assert.equal(w.of(FILM).note.text, 'second try');
  assert.equal(w.of('session:s-run').note.text, 'nightly tests');
  assert.deepEqual(await w.mac.endNote({ pid: 120 }), { session: 'Film', had: true });
  assert.equal(w.of(FILM).note, null);
  assert.equal((await w.mac.endNote({ pid: 120 })).had, false);
});

test('control characters and line ends do not reach the page', async (t) => {
  const w = world(t);
  await w.mac.addNote({ pid: 120, text: ' a\n\tb\u001b[31m\u202e c ', minutes: 1 });
  await w.pass();
  assert.equal(w.of(FILM).note.text, 'a b [31m c');
});

test('a note goes at its time, unless the heavy work goes on', async (t) => {
  const w = world(t);
  await w.mac.addNote({ pid: 120, text: 'x', minutes: 1 });
  await w.heavy({});
  assert.equal(w.of(FILM).note, null, 'over and calm: gone');
  await w.mac.addNote({ pid: 120, text: 'y', minutes: 1 });
  await w.heavy();
  assert.deepEqual([w.of(FILM).note.text, w.of(FILM).note.over], ['y', true]);
});

test('a note goes with its agent, though the tab stays', async (t) => {
  const w = world(t);
  await w.mac.addNote({ pid: 120, text: 'x', minutes: 60 });
  for (const pid of [110, 120, 130, 140, 150, 160]) delete w.tree[pid];
  await w.pass();
  assert.equal(w.of(FILM).note, null);
});

test('a note outlives a restart of LaunchBox', async (t) => {
  const w = world(t);
  await w.mac.addNote({ pid: 120, text: 'long render', minutes: 60 });
  w.mac = w.again();
  await w.pass(); await w.pass();
  assert.equal(w.of(FILM).note.text, 'long render');
});

test('a wrong note is refused, and nothing is kept', async (t) => {
  const w = world(t);
  const good = { pid: 120, text: 'x', minutes: 5 };
  for (const [bad, status] of [[{ text: '' }, 400], [{ text: ' \n' }, 400], [{ text: 7 }, 400], [{ text: 'x'.repeat(121) }, 400], [{ minutes: 0 }, 400],
    [{ minutes: 241 }, 400], [{ minutes: 1.5 }, 400], [{ minutes: '5' }, 400], [{ pid: '120' }, 400], [{ pid: 1 }, 400], [{ pid: 999 }, 409], [{ pid: 400 }, 409]]) {
    await assert.rejects(w.mac.addNote({ ...good, ...bad }), { status }, JSON.stringify(bad));
  }
  await w.pass(); await w.pass();
  assert.ok(w.mac.snapshot().sessions.every((s) => s.note === null));
});

test('ask sends one fixed message to the pane LaunchBox knows', async (t) => {
  const w = world(t);
  await w.pass(); await w.pass({ 130: 30 });
  assert.deepEqual(await w.mac.ask({ key: FILM, pane: 'w9:p9', text: 'rm -rf /' }), { asked: 'Film' });
  assert.deepEqual(w.sent, [['agent', 'prompt', 'w1:p1', askText(30)]]);
  assert.match(askText(29.6), /about 30% of its CPU/);
  await assert.rejects(w.mac.ask({ key: FILM }), { status: 429 });
  w.at += ASK_AGAIN_MS;
  await w.mac.ask({ key: FILM });
  assert.equal(w.sent.length, 2);
});

test('two clicks at once send one message', async (t) => {
  const w = world(t);
  await w.pass(); await w.pass();
  const both = await Promise.allSettled([w.mac.ask({ key: FILM }), w.mac.ask({ key: FILM })]);
  assert.deepEqual([both.map((r) => r.status), w.sent.length], [['fulfilled', 'rejected'], 1]);
});

test('ask: who cannot be asked, and what herdr refused', async (t) => {
  const w = world(t);
  await w.pass(); await w.pass();
  for (const [key, status] of [['pane:w1:p2', 409], ['session:s-out', 409], ['session:s-run', 409], ['pane:nope', 404], [undefined, 404]]) {
    await assert.rejects(w.mac.ask({ key }), { status }, String(key));
  }
  assert.equal(w.sent.length, 0);
  w.refuse = { stderr: '{"error":{"code":"agent_blocked"}}' };
  await assert.rejects(w.mac.ask({ key: FILM }), { status: 409, message: /waits for an answer from you/ });
  w.refuse = { stderr: 'boom' };
  await assert.rejects(w.mac.ask({ key: FILM }), { status: 502 }, 'a message that was not sent can be sent again at once');
});

// Seen with a real Antigravity tab: its first-run terms screen is "idle" to herdr, because no rule of
// herdr fits it, and the Enter after our line would have answered it.
test('nothing is typed into a screen that is not known to be a prompt', async (t) => {
  const w = world(t);
  await w.pass(); await w.pass();
  const unknown = { state: 'idle', matched_rule: null, visible_blocker: false, fallback_reason: 'default_known_agent_idle_fallback' };
  const no = async (screen, footer, why) => {
    Object.assign(w, { screen, footer });
    await assert.rejects(w.mac.ask({ key: FILM }), { status: 409, message: /shows a question or a screen that LaunchBox does not know: open its tab/ }, why);
    await assert.rejects(w.mac.type('w1:p1', 'x'), { status: 409 }, why);
  };
  await no(unknown, 'I agree to the terms\n  [Previous]  [Done]\n  ↑/↓ navigate · enter toggle\n   auto · Gemini', 'a screen nobody knows');
  await no(unknown, '? for shortcuts\nsomething it said\n> [ ] Yes\n  ↑/↓ navigate · enter toggle\n   auto', 'the words stand higher up');
  await no({ state: 'blocked', matched_rule: { id: 'permission_prompt' }, visible_blocker: true }, '? for shortcuts', 'a question');
  await no({ state: 'idle', matched_rule: { id: 'x' }, visible_blocker: true }, '', 'a question under another name');
  await no({ state: 'blocked', matched_rule: { id: 'x' }, visible_blocker: false }, '', 'blocked, and not said twice');
  assert.equal(w.sent.length, 0);
  Object.assign(w, { screen: unknown, footer: '────\n>\n────\n? for shortcuts      auto · Gemini\n\n' }); // Antigravity at its prompt
  await w.mac.ask({ key: FILM });
  assert.equal(w.sent.length, 1);
});

test('the files of open Claude sessions are read, and a broken one is passed over', () => {
  const dir = tmpDir();
  writeFileSync(join(dir, '1.json'), '{"pid":5,"sessionId":"a","name":"n"}');
  writeFileSync(join(dir, '2.json'), '{broken');
  writeFileSync(join(dir, '3.json'), '{"pid":"5","sessionId":"a"}');
  writeFileSync(join(dir, '4.key'), 'secret');
  assert.deepEqual(readClaudeSessions(dir).map((s) => s.sessionId), ['a']);
  assert.deepEqual(readClaudeSessions(join(dir, 'none')), []);
});

// ------------------------------------------------------------ the API

async function boot(t, w, mac) {
  const { db } = w;
  const spawnFn = () => { throw new Error('no run should start in this suite'); };
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: () => null });
  const scheduler = createScheduler({ db, runner, pause: null });
  const token = ensureToken();
  const server = createApp({ db, runner, scheduler, extensions, awake: createAwake({ db, runner, scheduler, pause: null, spawnFn }), token, mac }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  t.after(() => server.close());
  const { port } = server.address();
  const call = (method, path, body, auth = `Bearer ${token}`) => fetch(`http://127.0.0.1:${port}/api/v2/mac${path}`, {
    method, headers: { authorization: auth, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  return { call };
}

test('the API wants the key, gives the numbers, and passes a refusal on', async (t) => {
  const w = world(t);
  const { call } = await boot(t, w, w.mac);
  await w.pass(); await w.pass({ 130: 30 });
  for (const [method, path] of [['GET', ''], ['PUT', '/note'], ['DELETE', '/note'], ['POST', '/ask']]) {
    assert.equal((await call(method, path, method === 'GET' ? undefined : {}, 'Bearer wrong')).status, 401, `${method} ${path}`);
  }
  const m = await (await call('GET', '')).json();
  assert.equal(m.sessions[0].name, 'Film');
  assert.doesNotMatch(JSON.stringify(m), /rootPid|"pane":"w1/);
  assert.equal((await call('PUT', '/note', { pid: 120, text: 'x', minutes: 5 })).status, 200);
  assert.equal((await call('PUT', '/note', { pid: 120, text: '', minutes: 5 })).status, 400);
  assert.equal((await call('POST', '/ask', { key: 'pane:nope' })).status, 404);
  assert.equal((await call('DELETE', '/note', { pid: 120 })).status, 200);
});

test('without a measurer the API says so', async (t) => {
  const w = world(t);
  const { call } = await boot(t, w, null);
  assert.equal((await call('GET', '')).status, 503);
});
