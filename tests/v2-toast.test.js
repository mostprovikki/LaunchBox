// Where /v2 toasts appear (claude-scheduler-e89, owner 2026-12-18): top center, just
// below the sticky app bar. Bottom-right was easy to miss in dark mode.
//
// Its own file: ui.js keeps one toast host per process (see v2-awake-degraded.test.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

function freshDom({ appbar = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><body>'
    + (appbar ? '<header class="appbar"><nav id="v2-nav"></nav><div id="v2-chips"></div></header>' : '')
    + '<main><div id="v2-page"></div></main></body></html>', { url: 'http://127.0.0.1:43410/v2', pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.location = dom.window.location;
  globalThis.localStorage = dom.window.localStorage;
  return dom;
}

let seq = 0;
const loadUi = () => import(`../public/v2/ui.js?toast=${++seq}`);

test('a toast sits top center, just below the app bar', async () => {
  freshDom();
  // jsdom lays nothing out: give the app bar the height it has at 1280 px (two rows).
  document.querySelector('.appbar').getBoundingClientRect = () => ({ top: 0, bottom: 117, left: 0, right: 1280, width: 1280, height: 117 });
  const { toast } = await loadUi();
  toast('Hold lifted on "frontdesk"', 'ok');
  const host = document.getElementById('v2-toasts');
  assert.ok(host, 'the toast host exists');
  assert.equal(host.style.position, 'fixed');
  assert.equal(host.style.top, '125px', '8 px below the app bar');
  assert.equal(host.style.left, '50%');
  assert.equal(host.style.transform, 'translateX(-50%)');
  assert.equal(host.style.bottom, '', 'no longer pinned to the bottom');
  assert.equal(host.style.right, '');
  assert.match(host.textContent, /Hold lifted/);
});

test('the next toast follows the app bar when it changes height', async () => {
  freshDom();
  const bar = document.querySelector('.appbar');
  bar.getBoundingClientRect = () => ({ top: 0, bottom: 117, left: 0, right: 1280, width: 1280, height: 117 });
  const { toast } = await loadUi();
  toast('first');
  bar.getBoundingClientRect = () => ({ top: 0, bottom: 64, left: 0, right: 1600, width: 1600, height: 64 });
  toast('second');
  assert.equal(document.getElementById('v2-toasts').style.top, '72px');
});

test('without an app bar a toast sits 16 px from the top', async () => {
  freshDom({ appbar: false });
  const { toast } = await loadUi();
  toast('no bar here');
  assert.equal(document.getElementById('v2-toasts').style.top, '16px');
});
