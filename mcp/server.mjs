// The MCP server: how an agent (Claude Code, Antigravity) talks to LaunchBox. Start it with
// bin/launchbox-mcp.mjs. It runs in the agent's tab, holds no state and decides nothing: each tool
// asks the LaunchBox API, under the rules every other caller has.
//
// A new tool is a new file in mcp/tools/: mac-note.mjs exports
//   name         'mac_note', the file name with _ for -
//   description  for the agent: what it does, and when to use it
//   inputSchema  { type: 'object', properties, required }; each property has a simple type
//   run(args, ctx)  -> the text of the answer. To refuse, throw new ToolError('a plain sentence').
// ctx.call(method, path, body) asks LaunchBox. ctx.caller.pid is the agent that started this server:
// send it as `pid`, and LaunchBox finds the session by itself. Never take a session from `args`.
//
// The caller is found by its parent processes only. HERDR_PANE_ID looks easier and is wrong: under a
// shared Antigravity server it is the tab that started that server (measured, claude-scheduler-a4v.5.1).
import { readdirSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { dataDir, defaultPort, env } from '../lib/paths.js';
import { readToken } from '../lib/token.js';

const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const ANSWER_MS = 45_000; // bd may take 15 s for each of its steps
const TYPES = {
  string: [(v) => typeof v === 'string', 'text'],
  integer: [Number.isInteger, 'a whole number'],
  number: [Number.isFinite, 'a number'],
  boolean: [(v) => typeof v === 'boolean', 'true or false'],
};

/** A refusal that the agent may read as it is. */
export class ToolError extends Error {}

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What is wrong with the input, in words, or null. */
function wrongInput({ properties = {}, required = [] }, args) {
  if (!isObject(args)) return 'the arguments must be an object';
  const missing = required.find((k) => !Object.hasOwn(args, k));
  if (missing) return `"${missing}" is missing`;
  for (const [k, v] of Object.entries(args)) {
    if (!Object.hasOwn(properties, k)) return `this tool does not know "${k}"`;
    const [fits, words] = TYPES[properties[k].type];
    if (!fits(v)) return `"${k}" must be ${words}`;
  }
  return null;
}

/** The tools of a folder, by name. A broken file is left out, so it costs the others nothing. */
export async function loadTools(dir, log) {
  const tools = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.mjs')).sort()) {
    try {
      const { name, description, inputSchema, run } = await import(pathToFileURL(join(dir, file)));
      if (name !== file.slice(0, -4).replaceAll('-', '_')) throw new Error(`its name is "${name}", not that of the file`);
      if (!description || inputSchema?.type !== 'object' || typeof run !== 'function') throw new Error('it needs a description, an inputSchema and run()');
      if (!Object.values(inputSchema.properties ?? {}).every((p) => Object.hasOwn(TYPES, p.type))) throw new Error(`a property has a type other than ${Object.keys(TYPES).join(', ')}`);
      tools.push({ name, description, inputSchema, run });
    } catch (err) { log(`${file} is left out: ${err.message}`); }
  }
  return tools;
}

/** One line in, at most one line out. */
export function createServer({ tools, ctx, write, log }) {
  const send = (id, body) => write(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
  const wrong = (id, code, message) => send(id, { error: { code, message } });

  async function call(id, params) {
    const tool = tools.find((t) => t.name === params?.name);
    if (!tool) return wrong(id, -32602, `there is no tool "${params?.name ?? ''}"`);
    const args = params.arguments ?? {};
    const problem = wrongInput(tool.inputSchema, args);
    if (problem) return wrong(id, -32602, `${tool.name}: ${problem}`);
    const say = (text, more) => send(id, { result: { ...more, content: [{ type: 'text', text }] } });
    try { return say(await tool.run(args, ctx)); } catch (err) {
      if (err instanceof ToolError) return say(err.message, { isError: true });
      log(`${tool.name} failed: ${err.stack}`);
      return say(`The tool ${tool.name} failed inside the LaunchBox MCP server.`, { isError: true });
    }
  }

  return {
    async handle(line) {
      if (!line.trim()) return;
      let m;
      try { m = JSON.parse(line); } catch { wrong(null, -32700, 'this line is not JSON'); return; }
      const idFits = m?.id === undefined || typeof m.id === 'string' || typeof m.id === 'number';
      if (!isObject(m) || typeof m.method !== 'string' || !idFits) { wrong(null, -32600, 'this is not a request'); return; }
      if (m.id === undefined) return; // a notification
      if (m.method === 'initialize') {
        const asked = m.params?.protocolVersion;
        send(m.id, { result: { protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'launchbox', version: '1' } } });
      } else if (m.method === 'ping') send(m.id, { result: {} });
      else if (m.method === 'tools/list') send(m.id, { result: { tools: tools.map(({ run, ...t }) => t) } });
      else if (m.method === 'tools/call') await call(m.id, m.params);
      else wrong(m.id, -32601, `LaunchBox does not know "${m.method}"`);
    },
  };
}

function port() {
  if (env('PORT')) return Number(env('PORT'));
  try { return Number(readFileSync(join(dataDir(), 'port'), 'utf8').trim()) || defaultPort(); } catch { return defaultPort(); }
}

/** Ask the LaunchBox API. The key is read each time, so a new one needs no restart of the agent. */
export async function callLaunchBox(method, path, body) {
  const key = readToken();
  if (!key) throw new ToolError('LaunchBox has no key on this Mac yet. Start LaunchBox once.');
  let res;
  let answer;
  try {
    res = await fetch(`http://127.0.0.1:${port()}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(ANSWER_MS),
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
    });
    answer = await res.json().catch(() => ({}));
  } catch (err) {
    if (err.name === 'TimeoutError') throw new ToolError('LaunchBox took too long to answer, so it is not known if this was done. Look before you repeat it.');
    throw new ToolError('LaunchBox does not answer. It may not be running. Go on with your work without it.');
  }
  if (!res.ok) throw new ToolError(String(answer.error ?? `LaunchBox said ${res.status}`).replaceAll(key, '[key]'));
  return answer;
}

/** Serve over stdio until the agent closes the pipe. */
export async function serve() {
  const log = (text) => console.error(`launchbox-mcp: ${text}`);
  console.log = console.error; // stdout is the protocol; one stray line breaks it
  const tools = await loadTools(join(import.meta.dirname, 'tools'), log);
  const ctx = { call: callLaunchBox, caller: { get pid() { return process.ppid; } } };
  const server = createServer({ tools, ctx, write: (line) => process.stdout.write(`${line}\n`), log });
  process.stdout.on('error', () => process.exit(0)); // the agent is gone
  createInterface({ input: process.stdin }).on('line', (line) => { server.handle(line); });
}
