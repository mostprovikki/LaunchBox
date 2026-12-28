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

async function mount(guards, { onApprove = null, pause = { mode: 'off' } } = {}) {
  const dom = new JSDOM('<!doctype html><html><body><header class="appbar"><nav id="v2-nav"></nav><div id="v2-chips"></div></header>'
    + '<div id="v2-banner" hidden></div></body></html>', { url: 'http://127.0.0.1:43410/v2', pretendToBeVisual: true });
  for (const k of ['window', 'document', 'location', 'history', 'localStorage', 'MutationObserver', 'KeyboardEvent', 'MouseEvent']) globalThis[k] = k === 'window' ? dom.window : dom.window[k];
  const world = { guards, posts: [], down: false };
  const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  globalThis.fetch = async (path, init = {}) => {
    if (world.down) throw new Error('down');
    if (path === '/api/v2/guards/approve') {
      world.posts.push(JSON.parse(init.body));
      const r = onApprove(world);
      return answer(r.status, r.body);
    }
    if (path === '/api/v2/guards') return answer(200, world.guards);
    if (path === '/api/pause') return answer(200, pause);
    if (path.startsWith('/api/runs')) return answer(200, { runs: [] });
    return answer(200, {});
  };
  polls = [];
  const chrome = await import(`../public/v2/chrome.js?guards=${++seq}`);
  chrome.mountChrome();
  await tick();
  return { ...world, world, banner: () => document.getElementById('v2-banner'), button: () => document.querySelector('[data-act="approve-guards"]'), poll: async () => { polls.at(-1)(); await tick(); } };
}

const CHANGED = { ok: false, approvedAt: '2026-12-28T10:00:00.000Z', changed: ['lib/run-profile.js'], digest: 'd1' };
const OK = { ok: true, approvedAt: '2026-12-28T11:00:00.000Z', changed: [], digest: 'd1' };

test('approved guards show nothing', async () => {
  const w = await mount(OK);
  assert.equal(w.banner().hidden, true);
});

test('changed guards say what stopped, name the file and send back the digest that was shown', async () => {
  const w = await mount(CHANGED, { pause: { mode: 'hold' }, onApprove: (x) => { x.guards = OK; return { status: 200, body: OK }; } });
  assert.equal(w.banner().hidden, false);
  assert.match(w.banner().textContent, /No bead can start\..*lib\/run-profile\.js/s);
  w.button().click();
  await tick();
  assert.deepEqual(w.world.posts, [{ digest: 'd1' }]);
  assert.equal(w.button(), null, 'gone once approved');
  assert.match(w.banner().textContent, /^Hold\./, 'and the pause banner it covered is back');
});

test('a denied approval keeps the banner and its button', async () => {
  const w = await mount(CHANGED, { onApprove: () => ({ status: 403, body: { error: 'denied', code: 'approval_denied' } }) });
  w.button().click();
  await tick();
  assert.equal(w.button().textContent, 'Approve');
  assert.equal(w.button().disabled, false);
});

test('a poll with nothing new leaves the button alone, and a new change redraws it', async () => {
  const w = await mount(CHANGED);
  const btn = w.button();
  btn.focus();
  await w.poll();
  assert.equal(w.button(), btn);
  assert.equal(document.activeElement, btn);
  w.world.guards = { ...CHANGED, changed: ['lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js', 'lib/e.js'], digest: 'd2' };
  await w.poll();
  assert.match(w.banner().textContent, /lib\/a\.js, lib\/b\.js, lib\/c\.js and 2 more/);
});

test('the first approval says so, and an unreachable daemon is said first', async () => {
  const w = await mount({ ok: false, approvedAt: null, changed: [], digest: 'd1' });
  assert.match(w.banner().textContent, /need your approval once/);
  w.world.down = true;
  await w.poll();
  assert.match(w.banner().textContent, /Daemon unreachable/);
  assert.equal(w.button(), null);
});
