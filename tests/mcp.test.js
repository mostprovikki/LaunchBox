// The MCP server (claude-scheduler-a4v.5.1): the real program over stdio, with the real LaunchBox
// API behind it. Only `ps` and herdr are made up, so that this test process is "in a tab".
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer as createHttp } from 'node:http';
import { createInterface } from 'node:readline';
import { copyFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpData, tmpDir, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createMacLoad } from '../lib/mac-load.js';
import { createApp } from '../server.js';
import { createServer, loadTools } from '../mcp/server.mjs';

const ROOT = join(import.meta.dirname, '..');
const TOOLS = join(ROOT, 'mcp', 'tools');
const ask = (method, params, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

/** LaunchBox on a free port. `tab`: the pids that are shells of a herdr tab. */
async function launchbox(t, tab = { [process.pid]: 'Film' }) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const pids = Object.keys(tab);
  const exec = async (file, args) => {
    if (file === '/bin/ps') return [`${process.pid} 1 0:01.00 1000 node`, ...pids.filter((p) => Number(p) !== process.pid).map((p) => `${p} 1 0:01.00 1000 -zsh`)].join('\n');
    return JSON.stringify({ result: {
      'pane list': { panes: pids.map((p) => ({ pane_id: `w:${p}`, terminal_id: `t${p}`, tab_id: p, agent: 'claude', terminal_title_stripped: 'Cut the film' })) },
      'tab list': { tabs: pids.map((p) => ({ tab_id: p, label: tab[p] })) },
      'pane process-info': { process_info: { shell_pid: Number(args[3]?.slice(2)) } },
    }[args.slice(0, 2).join(' ')] });
  };
  const mac = createMacLoad({ db, exec, claudeSessions: () => [], cores: 10, load: () => 1, clock: () => ({ busy: 0, all: 0 }) });
  const spawnFn = () => { throw new Error('no run should start in this suite'); };
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: () => null });
  const scheduler = createScheduler({ db, runner, pause: null });
  const token = ensureToken();
  const server = createApp({ db, runner, scheduler, extensions, awake: createAwake({ db, runner, scheduler, pause: null, spawnFn }), token, mac }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  t.after(() => server.close());
  return { dir, token, port: server.address().port };
}

/** The program an agent starts. Every line it prints is kept, as it came. */
function program(t, { port, dir, env = {} }) {
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'launchbox-mcp.mjs')], { env: { ...process.env, LB_PORT: String(port), LB_DATA: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  const waiting = new Map();
  let errors = '';
  child.stderr.on('data', (d) => { errors += d; });
  createInterface({ input: child.stdout }).on('line', (line) => {
    lines.push(line);
    let m = null;
    try { m = JSON.parse(line); } catch { return; }
    waiting.get(m.id)?.(m);
  });
  const ended = new Promise((r) => { child.once('close', r); });
  t.after(async () => { child.stdin.end(); await ended; });
  let n = 0;
  return {
    lines, ended, errors: () => errors, stdin: child.stdin,
    send: (method, params) => new Promise((resolve, reject) => {
      const id = ++n;
      waiting.set(id, resolve);
      ended.then(() => reject(new Error(`the program ended: ${errors}`)));
      child.stdin.write(`${ask(method, params, id)}\n`);
    }),
  };
}

/** The server without a program around it, with tools of our own. */
function server(tools, ctx = {}) {
  const out = [];
  const s = createServer({ tools, ctx, write: (line) => out.push(JSON.parse(line)), log: () => {} });
  return { out, say: async (line) => { await s.handle(line); return out.at(-1); } };
}
const tool = (o = {}) => ({ name: 'add', description: 'adds', inputSchema: { type: 'object', properties: { a: { type: 'integer' }, why: { type: 'string' } }, required: ['a'] }, run: async ({ a }) => `got ${a}`, ...o });

// ------------------------------------------------------------ the program

test('tools/list names every file in mcp/tools', async (t) => {
  const p = program(t, await launchbox(t));
  const { result } = await p.send('tools/list', {});
  const files = readdirSync(TOOLS).filter((f) => f.endsWith('.mjs')).map((f) => f.slice(0, -4).replaceAll('-', '_')).sort();
  assert.ok(files.includes('whoami'));
  assert.deepEqual(result.tools.map((x) => x.name).sort(), files);
  for (const x of result.tools) {
    assert.deepEqual(Object.keys(x).sort(), ['description', 'inputSchema', 'name'], 'nothing of ours goes out');
    assert.equal(x.inputSchema.type, 'object');
    assert.ok(x.description.length > 20, x.name);
  }
});

test('an agent says hello, asks who it is, and leaves; only answers go to stdout', async (t) => {
  const p = program(t, await launchbox(t));
  const hello = await p.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.equal(hello.result.protocolVersion, '2025-06-18');
  assert.deepEqual(hello.result.capabilities, { tools: {} });
  assert.equal(hello.result.serverInfo.name, 'launchbox');
  p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.deepEqual((await p.send('ping')).result, {});
  const { result } = await p.send('tools/call', { name: 'whoami', arguments: {} });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.match(result.content[0].text, /You are the session "Film" \(Cut the film\)/);
  assert.equal(p.lines.length, 3, 'a notification gets no answer');
  p.stdin.end();
  assert.equal(await p.ended, 0, p.errors());
  for (const line of p.lines) assert.equal(JSON.parse(line).jsonrpc, '2.0');
});

test('a caller that LaunchBox cannot place is told so, and is given no name', async (t) => {
  const box = await launchbox(t, { 4242: 'Somebody else' });
  const p = program(t, { ...box, env: { HERDR_PANE_ID: 'w:4242' } });
  const { result } = await p.send('tools/call', { name: 'whoami', arguments: {} });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not run inside a session that LaunchBox can see/);
  assert.doesNotMatch(result.content[0].text, /Somebody/, 'the pane id in the environment can be that of another tab');
});

test('LaunchBox that is down, or has no key yet, gives a plain sentence, and the key is never said', async (t) => {
  const box = await launchbox(t);
  const closed = createHttp(); // a port that nobody listens on
  await new Promise((r) => { closed.listen(0, '127.0.0.1', r); });
  const { port } = closed.address();
  await new Promise((r) => { closed.close(r); });
  const down = await program(t, { ...box, port }).send('tools/call', { name: 'whoami', arguments: {} });
  assert.equal(down.result.isError, true);
  assert.match(down.result.content[0].text, /^LaunchBox does not answer\. It may not be running/);

  const bare = await program(t, { port: box.port, dir: tmpDir() }).send('tools/call', { name: 'whoami', arguments: {} });
  assert.match(bare.result.content[0].text, /^LaunchBox has no key on this Mac yet/);

  // A server that says the key back, in an error.
  const echo = createHttp((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: `bad ${req.headers.authorization}` })); });
  await new Promise((r) => { echo.listen(0, '127.0.0.1', r); });
  t.after(() => echo.close());
  const p = program(t, { ...box, port: echo.address().port });
  const said = await p.send('tools/call', { name: 'whoami', arguments: {} });
  assert.match(said.result.content[0].text, /^bad Bearer \[key\]$/);
  assert.ok(!(p.lines.join('') + p.errors()).includes(box.token));
});

// ------------------------------------------------------------ the protocol

test('what is wrong gets an MCP error, and the next line is still answered', async () => {
  const s = server([tool()]);
  const code = async (line) => (await s.say(line)).error?.code;
  assert.equal(await code('{broken'), -32700);
  assert.equal(s.out.at(-1).id, null);
  for (const line of ['[]', '"x"', 'null', '{"id":1}', '{"jsonrpc":"2.0","id":1,"method":5}', '{"jsonrpc":"2.0","id":{},"method":"ping"}']) assert.equal(await code(line), -32600, line);
  assert.equal(await code(ask('resources/list')), -32601);
  assert.equal(await code(ask('tools/call', { name: 'nope', arguments: {} })), -32602);
  assert.match(s.out.at(-1).error.message, /no tool "nope"/);
  assert.equal(await code(ask('tools/call', { name: 'constructor' })), -32602);
  assert.equal(await code(ask('tools/call')), -32602);
  const before = s.out.length;
  await s.say('');
  await s.say('{"jsonrpc":"2.0","method":"notifications/cancelled"}');
  assert.equal(s.out.length, before, 'an empty line and a notification get no answer');
  assert.deepEqual((await s.say(ask('ping', undefined, 'a'))), { jsonrpc: '2.0', id: 'a', result: {} });
});

test('a version we do not speak is answered with the newest one we do', async () => {
  const s = server([]);
  assert.equal((await s.say(ask('initialize', { protocolVersion: '2024-11-05' }))).result.protocolVersion, '2024-11-05');
  assert.equal((await s.say(ask('initialize', { protocolVersion: '1999-01-01' }))).result.protocolVersion, '2025-06-18');
  assert.equal((await s.say(ask('initialize'))).result.protocolVersion, '2025-06-18');
});

test('input that does not fit the tool never reaches it', async () => {
  const got = [];
  const s = server([tool({ run: async (args) => { got.push(args); return 'ok'; } })]);
  for (const [args, says] of [
    [{}, /"a" is missing/], [{ a: 'x' }, /"a" must be a whole number/], [{ a: 1.5 }, /"a" must be a whole number/], [{ a: 1, why: 2 }, /"why" must be text/],
    [{ a: 1, session: 'other' }, /does not know "session"/], [[], /must be an object/], ['x', /must be an object/],
  ]) {
    const { error } = await s.say(ask('tools/call', { name: 'add', arguments: args }));
    assert.equal(error?.code, -32602, JSON.stringify(args));
    assert.match(error.message, says);
  }
  assert.deepEqual(got, []);
  assert.equal((await s.say(ask('tools/call', { name: 'add', arguments: { a: 1 } }))).result.content[0].text, 'ok');
  assert.deepEqual(got, [{ a: 1 }]);
});

test('a tool that breaks costs its own answer only, and its details stay out of it', async () => {
  const s = server([tool({ run: async () => { throw new TypeError('/secret/path is not a function'); } })]);
  const { result } = await s.say(ask('tools/call', { name: 'add', arguments: { a: 1 } }));
  assert.deepEqual(result, { isError: true, content: [{ type: 'text', text: 'The tool add failed inside the LaunchBox MCP server.' }] });
});

test('a tool file that is broken is left out and named; the others still work', async () => {
  const dir = tmpDir();
  const said = [];
  copyFileSync(join(TOOLS, 'whoami.mjs'), join(dir, 'whoami.mjs'));
  writeFileSync(join(dir, 'bad.mjs'), 'export const name = ;');
  writeFileSync(join(dir, 'half.mjs'), 'export const name = "half";');
  writeFileSync(join(dir, 'liar.mjs'), 'export const name = "whoami"; export const description = "x"; export const inputSchema = { type: "object" }; export const run = () => "";');
  writeFileSync(join(dir, 'notes.txt'), 'x');
  const tools = await loadTools(dir, (line) => said.push(line));
  assert.deepEqual(tools.map((x) => x.name), ['whoami']);
  assert.equal(said.length, 3);
  for (const f of ['bad.mjs', 'half.mjs', 'liar.mjs']) assert.ok(said.some((l) => l.includes(f)), f);
});
