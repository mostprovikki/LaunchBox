// A LaunchBox with agents in herdr tabs, for the tests of the MCP tools: the real API and the real
// tools; `ps` and herdr are made up.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpData, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createMacLoad } from '../lib/mac-load.js';
import { createAgentMessages } from '../lib/agent-messages.js';
import { createApp } from '../server.js';
import { callLaunchBox, createServer, loadTools } from '../mcp/server.mjs';

/**
 * `tree`: pid -> [parent, command]. `panes`: tab -> { shell, label, agent }.
 * `more(w)`: what else createApp gets, from the world so far.
 */
export async function agentWorld(t, { tree, panes, more = () => ({}) }) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  // `typed`: what reached a tab. `refuse`: what herdr answers instead.
  const w = { db, dir, tree, panes, at: Date.now(), cpu: {}, load: 1, typed: [], refuse: null, clock: { busy: 0, all: 0 } };
  const exec = async (file, args) => {
    if (file === '/bin/ps') return Object.entries(w.tree).map(([pid, [ppid, cmd]]) => `${pid} ${ppid} 0:${(w.cpu[pid] ?? 0).toFixed(2)} 1000 ${cmd}`).join('\n');
    const what = args.slice(0, 2).join(' ');
    if (what === 'agent explain') return JSON.stringify(w.panes[args[3].split(':')[0]].screen ?? { state: 'idle', matched_rule: { id: 'live_prompt_box' }, visible_blocker: false });
    if (what === 'agent read') return '';
    if (what === 'agent prompt') {
      if (w.refuse) throw Object.assign(new Error('x'), { stderr: w.refuse });
      w.typed.push(args.slice(2));
      return '';
    }
    const all = Object.entries(w.panes);
    return JSON.stringify({ result: {
      'pane list': { panes: all.map(([id, p]) => ({ pane_id: `${id}:p1`, terminal_id: id, tab_id: id, agent: p.agent, agent_status: p.status, focused: p.focused ?? false, terminal_title_stripped: p.title })) },
      'tab list': { tabs: all.map(([tab_id, p]) => ({ tab_id, label: p.label })) },
      'pane process-info': { process_info: { shell_pid: w.panes[args[3]?.split(':')[0]]?.shell } },
    }[what] });
  };
  w.mac = createMacLoad({ db, exec, claudeSessions: () => [], now: () => w.at, cores: 10, load: () => w.load, clock: () => ({ ...w.clock }) });
  w.messages = createAgentMessages({ db, mac: w.mac, now: () => w.at });
  /** Ten seconds in which these processes used so many seconds of CPU. */
  w.pass = async (used = {}) => {
    w.at += 10_000;
    for (const [pid, s] of Object.entries(used)) w.cpu[pid] = (w.cpu[pid] ?? 0) + s;
    w.clock.all += 100; w.clock.busy += Object.values(used).reduce((a, b) => a + b, 0);
    await w.mac.sample();
  };
  const spawnFn = () => { throw new Error('no run should start in this suite'); };
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: () => null });
  const scheduler = createScheduler({ db, runner, pause: null });
  const token = ensureToken();
  const server = createApp({ db, runner, scheduler, extensions, awake: createAwake({ db, runner, scheduler, pause: null, spawnFn }), token, mac: w.mac, messages: w.messages, ...more(w) }).listen(0, '127.0.0.1');
  await new Promise((r) => { server.once('listening', r); });
  const { port } = server.address();
  const before = process.env.LB_PORT;
  process.env.LB_PORT = String(port);
  t.after(() => { server.close(); if (before === undefined) delete process.env.LB_PORT; else process.env.LB_PORT = before; });
  const tools = await loadTools(join(import.meta.dirname, '..', 'mcp', 'tools'), (line) => { throw new Error(line); });
  w.api = (method, path, body) => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  /** The agent with this pid calls a tool. -> { text, refused } */
  w.use = async (pid, name, args = {}) => {
    const out = [];
    const s = createServer({ tools, ctx: { call: callLaunchBox, caller: { pid } }, write: (line) => out.push(JSON.parse(line)), log: (line) => { throw new Error(line); } });
    await s.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }));
    assert.equal(out[0].error, undefined, JSON.stringify(out[0].error));
    return { text: out[0].result.content[0].text, refused: out[0].result.isError === true };
  };
  return w;
}
