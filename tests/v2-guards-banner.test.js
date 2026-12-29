// The /v2 banner that says LaunchBox's own limits changed and asks for approval
// (claude-scheduler-2g5). Own file for the reason in tests/v2-awake-degraded.test.js:
// public/v2's modules keep process-wide state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

let polls = [];
globalThis.setInterval = (fn) => { polls.push(fn); return 0; };
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));
let seq = 0;

async function mount(guards, { pause = { mode: 'off' } } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><header class="appbar"><nav id="v2-nav"></nav><div id="v2-chips"></div></header>'
    + '<div id="v2-banner" hidden></div></body></html>', { url: 'http://127.0.0.1:43410/v2', pretendToBeVisual: true });
  for (const k of ['window', 'document', 'location', 'history', 'localStorage', 'MutationObserver', 'KeyboardEvent', 'MouseEvent']) globalThis[k] = k === 'window' ? dom.window : dom.window[k];
  const world = { guards, down: false };
  const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (path, init = {}) => {
    if (world.down) throw new Error('down');
    if (path === '/api/v2/guards') return answer(200, world.guards);
    if (path === '/api/pause') return answer(200, pause);
    if (path.startsWith('/api/runs')) return answer(200, { runs: [] });
    return answer(200, {});
  };
  polls = [];
  const chrome = await import(`../public/v2/chrome.js?guards=${++seq}`);
  chrome.mountChrome();
  await tick();
  return { ...world, world, banner: () => document.getElementById('v2-banner'), poll: async () => { polls.at(-1)(); await tick(); } };
}

const CHANGED = { ok: false, approvedAt: '2026-12-28T10:00:00.000Z', changed: ['lib/run-profile.js'], digest: 'd1' };
const OK = { ok: true, approvedAt: '2026-12-28T11:00:00.000Z', changed: [], digest: 'd1' };

test('approved guards show nothing', async () => {
  const w = await mount(OK);
  assert.equal(w.banner().hidden, true);
});

test('changed guards say what stopped, name the files and where to approve, with no button here', async () => {
  const w = await mount(CHANGED, { pause: { mode: 'hold' } });
  assert.equal(w.banner().hidden, false);
  assert.match(w.banner().textContent, /No bead can start\..*lib\/run-profile\.js\. To read and approve them, restart LaunchBox in its terminal\./s);
  assert.equal(w.banner().querySelector('button'), null);
  w.world.guards = { ...CHANGED, changed: ['lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js', 'lib/e.js'], digest: 'd2' };
  await w.poll();
  assert.match(w.banner().textContent, /lib\/a\.js, lib\/b\.js, lib\/c\.js and 2 more/);
  w.world.guards = OK;
  await w.poll();
  assert.match(w.banner().textContent, /^Hold\./, 'and the pause banner it covered is back');
});

test('the first approval says so, and an unreachable daemon is said first', async () => {
  const w = await mount({ ok: false, approvedAt: null, changed: [], digest: 'd1' });
  assert.match(w.banner().textContent, /need your approval once/);
  w.world.down = true;
  await w.poll();
  assert.match(w.banner().textContent, /Daemon unreachable/);
});
