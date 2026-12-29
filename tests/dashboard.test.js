// The Claude sessions dashboard behind LaunchBox's key (claude-scheduler-bfy, lib/dashboard.js).
// The program is not in this repo, so a small one with the same parts stands in for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createDashboard, DASHBOARD_FILE } from '../lib/dashboard.js';
import { LIVE_FILES } from '../lib/guard-files.js';

const PROGRAM = `
import http.server, json
class _Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def out(self, kind, text):
        b = text.encode(); self.send_response(200); self.send_header('Content-Type', kind); self.send_header('Content-Length', str(len(b))); self.end_headers(); self.wfile.write(b)
    def do_GET(self):
        if self.path == '/api/sessions': self.out('application/json', json.dumps({'images': [{'src': '/claude-sessions-assets/a.png'}], 'prompt': 'a "src": "/claude-sessions-assets/ in text', 'root': self.server.root}))
        else: self.out('text/html', "await fetch(p,{}) await fetch(p,{})")
    def do_POST(self):
        self.out('application/json', json.dumps({'did': self.path, 'body': self.rfile.read(int(self.headers['Content-Length'])).decode()}))
class _Server(http.server.ThreadingHTTPServer):
    daemon_threads = True
def serve(root, include_all=False, port=0, open_browser=True):
    s = _Server(('127.0.0.1', port), _Handler); s.root = root; s.serve_forever()
`;
const freePort = () => new Promise((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function box(t, { program = PROGRAM, port } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cs-dash-'));
  const file = join(dir, 'program');
  if (program) writeFileSync(file, program);
  const children = [];
  const at = port ?? await freePort();
  const d = createDashboard({
    file, root: '/the/sessions', socket: join(dir, 's.sock'), port: at, appPort: 43400,
    spawnFn: (...a) => { const c = spawn(...a); children.push(c); return c; },
  });
  t.after(async () => { await d.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (path, init) => { const r = await fetch(`http://127.0.0.1:${at}${path}`, init); return { status: r.status, headers: r.headers, text: await r.text() }; };
  return { d, call, children, port: at };
}
const json = (body, headers = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test('only an address with the secret is answered, and two opens start one program', async (t) => {
  const { d, call, children } = await box(t);
  const first = d.open();
  const b = await d.open();
  assert.equal((await call(b.path)).status, 200, 'the second is not told an address that does not answer yet');
  const a = await first;
  assert.deepEqual(a, b);
  await d.open();
  assert.equal(children.length, 1);
  assert.match(a.path, /^\/[0-9a-f]{48}\/$/);
  assert.equal(JSON.parse((await call(`${a.path}api/sessions`)).text).root, '/the/sessions');
  for (const p of ['/', '/api/sessions', `/${'0'.repeat(48)}/api/sessions`, `${a.path.slice(0, -1)}x/api/sessions`]) {
    const r = await call(p);
    assert.equal(r.status, 403, p);
    assert.doesNotMatch(r.text, /the\/sessions/);
  }
  assert.equal((await call(`${a.path}api/sessions`, { headers: { origin: 'http://127.0.0.1:9' } })).status, 403);
});

test('a name that only points at this Mac is refused', async (t) => {
  const { d, port } = await box(t);
  const { path } = await d.open();
  const status = await new Promise((r) => { http.get({ host: '127.0.0.1', port, path, headers: { host: `evil.example:${port}` } }, (res) => { res.resume(); r(res.statusCode); }); });
  assert.equal(status, 403);
});

test('its own delete is refused, because LaunchBox asks for Touch ID; rename goes through', async (t) => {
  const { d, call } = await box(t);
  const { path } = await d.open();
  for (const p of ['api/delete', 'api/delete?x', 'api//delete', 'api/other']) assert.equal((await call(path + p, json({ ids: ['a'] }))).status, 403, p);
  assert.match((await call(`${path}api/delete`, json({}))).text, /asks for Touch ID/);
  assert.deepEqual(JSON.parse((await call(`${path}api/rename`, json({ id: 'a' }))).text), { did: '/api/rename', body: '{"id":"a"}' });
  assert.equal((await call(`${path}api/rename`, { method: 'POST', body: '{}' })).status, 415);
  assert.equal((await call(`${path}api/delete`, { method: 'DELETE' })).status, 405);
});

test('its page asks with the secret, may reach nothing outside, and only LaunchBox may frame it', async (t) => {
  const { d, call } = await box(t);
  const { path } = await d.open();
  const page = await call(path);
  assert.equal(page.text, `await fetch('${path.slice(0, -1)}'+p,{}) `.repeat(2).trim());
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /default-src 'none'.*connect-src 'self'.*frame-ancestors http:\/\/127\.0\.0\.1:43400 http:\/\/localhost:43400$/);
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
  const data = JSON.parse((await call(`${path}api/sessions`)).text);
  assert.deepEqual([data.images[0].src, data.prompt], [`${path}claude-sessions-assets/a.png`, 'a "src": "/claude-sessions-assets/ in text']);
});

test('not there, broken, or its port taken: each says so, and the next open tries again', async (t) => {
  await assert.rejects((await box(t, { program: null })).d.open(), { code: 'dashboard-missing', status: 404 });
  await assert.rejects((await box(t, { program: 'raise ValueError("no good")' })).d.open(), (e) => e.code === 'dashboard-failed' && /no good/.test(e.message));
  const other = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => { other.once('listening', r); });
  const w = await box(t, { port: other.address().port });
  await assert.rejects(w.d.open(), { code: 'dashboard-port' });
  await new Promise((r) => { other.close(r); });
  assert.ok((await w.d.open()).path);
});

test('a program that stopped is started again, and it ends when LaunchBox’s end of the pipe closes', async (t) => {
  const { d, call, children } = await box(t);
  const { path } = await d.open();
  const ended = new Promise((r) => { children[0].once('exit', r); });
  children[0].stdin.end();
  await Promise.race([ended, new Promise((r, no) => { setTimeout(() => no(new Error('it is still running')), 5000).unref(); })]);
  assert.equal((await call(`${path}api/sessions`)).status, 502);
  await d.open();
  assert.equal(children.length, 2);
  assert.equal((await call(`${path}api/sessions`)).status, 200);
});

test('a change to the program waits for the owner, and start.mjs runs the approved copy', () => {
  assert.ok(LIVE_FILES.includes(DASHBOARD_FILE));
  assert.ok(readFileSync(new URL('../start.mjs', import.meta.url), 'utf8').includes(`dashboardFile: approvedFile(dataDir, '${DASHBOARD_FILE}')`));
  assert.equal(existsSync('/usr/bin/python3'), true);
});
