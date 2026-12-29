// The frame of the sessions dashboard in /v3 (claude-scheduler-bfy).
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const settle = () => new Promise((r) => { setTimeout(r, 10); });
async function open(answer, url = 'http://127.0.0.1:43410/v3') {
  const dom = new JSDOM('<!doctype html><html data-theme="dark"><body><div id="page"></div></body></html>', { url });
  globalThis.window = dom.window;
  for (const k of ['document', 'location', 'history', 'localStorage']) globalThis[k] = dom.window[k];
  const calls = [];
  const world = { answer };
  globalThis.fetch = async (path, init) => {
    calls.push(`${init?.method ?? 'GET'} ${path}`);
    const { status, body } = world.answer;
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  const { default: dashboard } = await import('../public/v3/pages/dashboard.js');
  const host = document.getElementById('page');
  const stop = dashboard(host);
  await settle();
  return { host, calls, world, stop, frame: () => host.querySelector('iframe') };
}
const OK = { status: 200, body: { port: 43413, path: '/abc/' } };

test('it opens in a frame of another port, in LaunchBox’s theme, that cannot take over the page', async () => {
  const w = await open(OK);
  assert.deepEqual(w.calls, ['POST /api/sessions-dashboard']);
  assert.equal(w.frame().getAttribute('src'), 'http://127.0.0.1:43413/abc/?theme=dark');
  assert.doesNotMatch(w.frame().getAttribute('sandbox'), /top-navigation/);
  assert.equal(w.host.querySelector('a').getAttribute('href'), '#sessions');
});

test('a failure says why and can be tried again; a phone is told where it opens', async () => {
  const w = await open({ status: 404, body: { code: 'dashboard-missing', error: 'The sessions <b>dashboard</b> is not in LaunchBox’s folder.' } });
  assert.equal(w.frame(), null);
  assert.match(w.host.textContent, /did not open.*<b>dashboard<\/b> is not in/s);
  w.world.answer = OK;
  w.host.querySelector('[data-act="reload"]').click();
  await settle();
  assert.ok(w.frame());
  const phone = await open(OK, 'https://box.example.org/v3');
  assert.deepEqual(phone.calls, []);
  assert.match(phone.host.textContent, /Only on the Mac/);
});
