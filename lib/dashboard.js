// lib/dashboard.js — the Claude sessions dashboard in a frame (claude-scheduler-bfy).
//
// claude-sessions-dashboard is a separate program: one Python file with its own small web server.
// By itself that server has no key, so any program on this Mac could read every session through it
// and delete them. Here it listens only on a socket file in the data dir, and this gate, on a port
// of its own, passes on requests whose address starts with a secret that only a signed-in LaunchBox
// page is given. Its own port, so the frame is another origin and cannot reach LaunchBox's key.
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import http from 'node:http';

export const DASHBOARD_FILE = 'claude-sessions-dashboard/claude-sessions';
/** Its place in LaunchBox's block of ports (~/.claude/ports.json). */
export const DASHBOARD_PORT_OFFSET = 3;

const PYTHON = '/usr/bin/python3';
// The program as it is, but on a socket file. It ends when LaunchBox does: its stdin closes.
const LAUNCH = `
import importlib.machinery, importlib.util, os, socket, socketserver, sys, threading
file, sock, root = sys.argv[1:4]
loader = importlib.machinery.SourceFileLoader('claude_sessions', file)
m = importlib.util.module_from_spec(importlib.util.spec_from_loader('claude_sessions', loader))
sys.modules['claude_sessions'] = m
loader.exec_module(m)
class Server(m._Server):
    address_family = socket.AF_UNIX
    def __init__(self, _address, handler):
        super().__init__(sock, handler)
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = 'localhost', 0
m._Server = Server
threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()
m.serve(root, port=1, open_browser=False)
`;
const START_MS = 15_000;

// It names no outside address, so nothing of a session can be sent away (nor its web font fetched).
const csp = (appPort) => "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; "
  + `connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors http://127.0.0.1:${appPort} http://localhost:${appPort}`;

export class DashboardError extends Error {
  constructor(code, message, status) { super(message); Object.assign(this, { code, status }); }
}

/**
 * `file` the program, `root` where Claude keeps its sessions, `socket` its socket file,
 * `port` the gate's, `appPort` LaunchBox's own. Nothing runs before the first open().
 */
export function createDashboard({ file, root, socket, port, appPort, spawnFn = spawn }) {
  const secret = randomBytes(24).toString('hex');
  const prefix = `/${secret}`;
  let child = null;
  let gate = null;
  let opening = null;

  const ask = (path, { method = 'GET', body = null } = {}) => new Promise((resolve, reject) => {
    const req = http.request({
      socketPath: socket, path, method,
      headers: { host: '127.0.0.1', ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}) },
    }, (res) => {
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] ?? '', body: Buffer.concat(parts) }));
    });
    req.on('error', reject);
    req.end(body ?? undefined);
  });

  async function startProgram() {
    if (child) return;
    if (!existsSync(file)) throw new DashboardError('dashboard-missing', 'The sessions dashboard is not in LaunchBox’s folder.', 404);
    rmSync(socket, { force: true }); // left by one that was killed
    let said = '';
    const mine = spawnFn(PYTHON, ['-I', '-B', '-c', LAUNCH, file, socket, root], { stdio: ['pipe', 'ignore', 'pipe'] });
    child = mine;
    mine.stdin.on('error', () => {});
    mine.stderr.on('data', (d) => { said = `${said}${d}`.slice(-400); });
    const over = () => { if (child === mine) child = null; };
    mine.on('error', (err) => { said = err.message; over(); });
    mine.on('exit', over);
    for (const end = Date.now() + START_MS; child === mine && Date.now() < end;) {
      try { await ask('/favicon.ico'); return; } catch { await new Promise((r) => { setTimeout(r, 60); }); }
    }
    mine.kill();
    over();
    throw new DashboardError('dashboard-failed', `The sessions dashboard did not start. ${said.trim().split('\n').at(-1) ?? ''}`.trim(), 502);
  }

  const known = (url) => {
    const got = Buffer.from(url.slice(0, prefix.length));
    return got.length === prefix.length && timingSafeEqual(got, Buffer.from(prefix)) && url[prefix.length] === '/';
  };

  // The program asks for "/api/…" and "/claude-sessions-assets/…": both get the secret in front.
  // In JSON a quote inside a session's own text is written \", so only a real src matches.
  function withPrefix({ type, body }) {
    if (type.startsWith('text/html')) return Buffer.from(String(body).replaceAll('await fetch(p,', `await fetch('${prefix}'+p,`));
    if (type.startsWith('application/json')) return Buffer.from(String(body).replaceAll('"src": "/claude-sessions-assets/', `"src": "${prefix}/claude-sessions-assets/`));
    return body;
  }

  async function pass(req, res) {
    const send = (status, type, body) => res.writeHead(status, {
      'content-type': type, 'content-security-policy': csp(appPort), 'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body),
    }).end(body);
    const no = (status, error) => send(status, 'application/json; charset=utf-8', JSON.stringify({ error }));
    const { host = '', origin } = req.headers;
    if (!known(req.url) || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(host)) return no(403, 'Open this from LaunchBox.');
    if (origin && origin !== `http://${host}`) return no(403, 'Open this from LaunchBox.');
    const path = req.url.slice(prefix.length);
    if (req.method === 'POST') {
      // LaunchBox deletes a session only with Touch ID, so this one does not get round it.
      if (!['/api/rename', '/api/reveal'].includes(path)) return no(403, 'Delete it on LaunchBox’s own Sessions page: that asks for Touch ID.');
      if (!String(req.headers['content-type']).startsWith('application/json')) return no(415, 'content-type must be application/json');
    } else if (req.method !== 'GET') return no(405, 'not allowed');
    const parts = [];
    let size = 0;
    for await (const d of req) { size += d.length; if (size > 64_000) return no(413, 'too large'); parts.push(d); }
    try {
      const got = await ask(path, { method: req.method, body: req.method === 'POST' ? Buffer.concat(parts) : null });
      return send(got.status, got.type, withPrefix(got));
    } catch { return no(502, 'The sessions dashboard stopped. Open it again from LaunchBox.'); }
  }

  function openGate() {
    if (gate) return null;
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => { pass(req, res).catch(() => res.destroy()); });
      server.once('error', (err) => reject(new DashboardError('dashboard-port',
        err.code === 'EADDRINUSE' ? `Port ${port} is in use by another program, so the sessions dashboard cannot open.` : err.message, 502)));
      server.listen(port, '127.0.0.1', () => { gate = server; resolve(); });
    });
  }

  return {
    /** Starts it when needed. The page adds its own host name in front. */
    open() {
      opening ??= (async () => { await startProgram(); await openGate(); return { port, path: `${prefix}/` }; })().finally(() => { opening = null; });
      return opening;
    },
    async close() {
      const was = child;
      child = null;
      was?.kill();
      gate?.closeAllConnections();
      if (gate) await new Promise((r) => { gate.close(r); });
      gate = null;
      rmSync(socket, { force: true });
    },
  };
}
