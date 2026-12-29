// The Settings page of /v3 (claude-scheduler-6ei.15): every setting of v2, the bar with
// Save and Undo, a refusal at its field, and the two ways to remove things. The refusals
// come from the real server, so they are in the words the page will meet.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { extensions, fakeSpawn, tmpData } from './helpers.js';
import { openDb } from '../lib/db.js';
import { manifest } from '../lib/extensions.js';
import { ensureDirs } from '../lib/paths.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { ensureToken } from '../lib/token.js';
import { createApp } from '../server.js';

const PAGE = '<!doctype html><html data-theme="light"><body><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
window.confirm = () => { throw new Error('the page must not call confirm()'); };
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));
const HOUR = 3_600_000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();

// ------------------------------------------------------------ the data
const EXTENSIONS = manifest(extensions);
const SETTINGS = {
  paused: false, pauseMode: 'off', softGraceMs: 90_000, home: '/h', usagePollSec: 180, usageShow: 'banner', usageWarnPct: 75, usageCritPct: 85,
  awakeResetLeadMin: 20, projectRoots: '/h/code\n/h/work', beadsPollSec: 60, bdPath: 'bd', worktreeRoot: '/h/.launchbox/worktrees', burstMinGapMin: 15,
  approvalDegraded: false, approvalDegradedReason: null, budgetGuard: true, reserveFiveHourPct: 80, reserveWeeklyPct: 95, pauseOnWarning: false,
  extensions: { claude: { claudePath: 'claude', maxConcurrent: 2 } },
};
const usage = (o = {}) => ({
  capturedAt: ago(60_000), checkedAt: ago(60_000), ok: true, stale: false, available: true, pollSec: 180,
  windows: {
    five_hour: { percent: 46, resetsAt: new Date(Date.now() + 2 * HOUR).toISOString() },
    seven_day: { percent: 41.4, resetsAt: new Date(Date.now() + 50 * HOUR).toISOString() },
  }, ...o,
});
const snap = (ms, pct) => ({ capturedAt: ago(ms), ok: true, windows: { five_hour: { percent: pct } } });
const fail = (status, body) => ({ status, body });

// ------------------------------------------------------------ the page
let copies = 0;
/** `replies`: "METHOD path" -> a body, a fail(), or a function of the sent body. */
async function open(t, { settings = {}, replies = {}, exts = EXTENSIONS } = {}) {
  const world = {
    settings: { ...structuredClone(SETTINGS), ...settings }, usage: usage(), awake: { mode: 'auto', until: null, active: true },
    snaps: [snap(60_000, 46), snap(3 * HOUR, 61)], replies, down: false,
  };
  const calls = [];
  const timers = new Map();
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  globalThis.fetch = async (path, init) => {
    const name = `${init.method} ${path.split('?')[0]}`;
    const body = init.body && JSON.parse(init.body);
    calls.push({ name, path, body });
    if (world.down) throw new TypeError('refused');
    let out = name in world.replies ? world.replies[name] : {
      'GET /api/settings': world.settings, 'GET /api/extensions': { extensions: exts }, 'GET /api/usage': world.usage,
      'GET /api/usage/history': { snapshots: world.snaps }, 'GET /api/awake': world.awake, 'PUT /api/settings': { ok: true },
    }[name];
    assert.ok(out, `the page asked for ${name}`);
    if (typeof out === 'function') out = await out(body);
    const status = out.body ? out.status : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(out.body ?? out) };
  };
  $('#toast').innerHTML = '';
  $('#page').innerHTML = '';
  document.documentElement.dataset.theme = 'light';
  localStorage.clear();
  history.replaceState(null, '', '/v3#settings');
  // The real router, a new one for each test, so an address does what it does in the app.
  const n = ++copies;
  let onHash = null;
  const listen = window.addEventListener;
  window.addEventListener = (name, fn, ...more) => { if (name === 'hashchange') onHash = fn; listen.call(window, name, fn, ...more); };
  const router = await import(`../public/v3/router.js?settings=${n}`);
  window.addEventListener = listen;
  const { default: page } = await import(`../public/v3/pages/settings.js?settings=${n}`);
  router.registerRoute('settings', page);
  router.registerRoute('today', (_, host) => { host.innerHTML = '<h1>Today</h1>'; });
  router.startRouter();
  t.after(async () => {
    location.hash = '#today';
    await settle();
    if (act('leave')) await press(act('leave'));
    assert.equal(words('#page'), 'Today');
    window.removeEventListener('hashchange', onHash);
    Object.assign(globalThis, real);
    assert.equal(timers.size, 0, 'the page leaves no timer behind');
  });
  await settle();
  return {
    calls, world,
    sent: (name) => calls.filter((c) => c.name === name).map((c) => c.body),
    poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); },
  };
}

const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => p, go }; };
const act = (name) => $(`#page [data-act="${name}"]`);
const danger = (word) => $(`[data-act="danger"][data-v="${word}"]`);
const press = async (node) => { assert.ok(node, 'the control is there'); node.focus(); node.click(); await settle(); };
const field = (key) => $$('[data-key]').find((n) => n.dataset.key === key);
const row = (key) => field(key).closest('.srow');
const errOf = (key) => { const n = row(key).querySelector('.err'); return n.hidden ? '' : text(n); };
const bar = () => $('.savebar');
/** Types or picks a value the way a reader does. */
async function fill(key, value) {
  const node = field(key);
  assert.ok(node, `the field ${key} is there`);
  if (node.type === 'checkbox') { if (node.checked !== value) node.click(); } else {
    node.value = value;
    node.dispatchEvent(new window.Event('input', { bubbles: true }));
    node.dispatchEvent(new window.Event('change', { bubbles: true }));
  }
  await settle(0);
}

// ------------------------------------------------------------ the fields

test('every setting of v2 can be changed in v3', async (t) => {
  // The keys as v2's page names them: `numField(r, 'key'`, `r.softGraceMs =`, `readers.usageShow =`.
  const src = readFileSync(join(import.meta.dirname, '../public/v2/pages/settings.js'), 'utf8');
  const keys = new Set([
    ...[...src.matchAll(/\b(?:num|path|switch|select|textarea)Field\((?:r|readers), '(\w+)'/g)].map((m) => m[1]),
    ...[...src.matchAll(/\b(?:r|readers)\.(\w+) = /g)].map((m) => m[1]),
  ]);
  assert.equal(keys.size, 14, [...keys].join());
  const { sent } = await open(t);
  // key -> what is typed, what is sent
  const to = {
    usageShow: ['compact', 'compact'], usagePollSec: ['240', 240], usageWarnPct: ['60', 60], usageCritPct: ['90', 90],
    budgetGuard: [false, false], reserveFiveHourPct: ['35', 65], reserveWeeklyPct: ['10', 90], pauseOnWarning: [true, true],
    softGraceMs: ['45', 45_000], awakeResetLeadMin: ['0', 0], projectRoots: ['/h/a\n/h/b', '/h/a\n/h/b'], beadsPollSec: ['30', 30],
    bdPath: ['/opt/bd', '/opt/bd'], worktreeRoot: ['/h/wt', '/h/wt'],
  };
  for (const key of keys) {
    assert.ok(to[key], `v2 can change ${key}: give it a value here`);
    await fill(key, to[key][0]);
    await press(act('save'));
    assert.deepEqual(sent('PUT /api/settings').at(-1), { [key]: to[key][1] }, `only ${key} is sent`);
    assert.equal(bar(), null);
  }
  for (const ext of EXTENSIONS) {
    for (const spec of ext.settings ?? []) {
      const [typed, wire] = spec.type === 'number' ? ['3', 3] : ['/opt/x', '/opt/x'];
      await fill(`${ext.id}.${spec.key}`, typed);
      await press(act('save'));
      assert.deepEqual(sent('PUT /api/settings').at(-1), { extensions: { [ext.id]: { [spec.key]: wire } } });
    }
  }
  await fill('burstMinGapMin', '5'); // new in v3
  await press(act('save'));
  assert.deepEqual(sent('PUT /api/settings').at(-1), { burstMinGapMin: 5 });
});

test('the stored values are shown in the units a reader uses, and each field says what it does', async (t) => {
  await open(t, { settings: { usageShow: 'off', reserveFiveHourPct: 30 } });
  const shown = Object.fromEntries($$('[data-key]').map((n) => [n.dataset.key, n.type === 'checkbox' ? n.checked : n.value]));
  assert.deepEqual(shown, {
    budgetGuard: true, reserveFiveHourPct: '70', reserveWeeklyPct: '5', pauseOnWarning: false, usagePollSec: '180',
    usageWarnPct: '75', usageCritPct: '85', usageShow: 'compact', softGraceMs: '90', awakeResetLeadMin: '20', burstMinGapMin: '15',
    projectRoots: '/h/code\n/h/work', worktreeRoot: '/h/.launchbox/worktrees', bdPath: 'bd', 'claude.claudePath': 'claude',
    beadsPollSec: '60', 'claude.maxConcurrent': '2',
  });
  assert.equal(bar(), null, 'nothing was changed');
  for (const n of $$('[data-key]')) {
    assert.ok(n.getAttribute('aria-label'), n.dataset.key);
    assert.ok(text(row(n.dataset.key).querySelector('small')), `${n.dataset.key} says what it does`);
  }
});

test('Touch ID is named at the fields that ask for it, and in the bar', async (t) => {
  await open(t);
  const asks = $$('[data-key]').filter((n) => /asks for Touch ID/.test(text(row(n.dataset.key)))).map((n) => n.dataset.key);
  assert.deepEqual(asks.sort(), ['bdPath', 'claude.claudePath', 'projectRoots', 'worktreeRoot']);
  await fill('beadsPollSec', '30');
  assert.match(text(bar()), /^You changed something/);
  await fill('bdPath', '/opt/bd');
  assert.match(text(bar()), /^Saving this asks for Touch ID/);
});

test('where Touch ID does not work, the page says that nothing is asked', async (t) => {
  await open(t, { settings: { approvalDegraded: true, approvalDegradedReason: 'not a <b>Mac</b>' } });
  assert.match(words('#s-note'), /without asking.*not a <b>Mac<\/b>/i);
  assert.doesNotMatch(words('#s-form'), /asks for Touch ID/);
});

// ------------------------------------------------------------ save, undo, refuse

test('the bar comes with a change and goes when it is taken back or undone', async (t) => {
  const { calls } = await open(t);
  await fill('beadsPollSec', '30');
  assert.ok(bar());
  await fill('beadsPollSec', '60');
  assert.equal(bar(), null);
  await fill('beadsPollSec', '30');
  await fill('budgetGuard', false);
  await fill('reserveFiveHourPct', '40');
  assert.equal(text(row('reserveFiveHourPct').querySelector('b')), '40%');
  await press(act('undo'));
  assert.equal(bar(), null);
  assert.equal(field('beadsPollSec').value, '60');
  assert.equal(field('budgetGuard').checked, true);
  assert.equal(text(row('reserveFiveHourPct').querySelector('b')), '20%');
  assert.ok(document.activeElement.dataset.key, 'the focus stays in the form');
  assert.ok(calls.every((c) => c.name.startsWith('GET ')));
});

test('a save shows what the server stored', async (t) => {
  const { world, sent } = await open(t);
  world.replies['PUT /api/settings'] = () => { world.settings.projectRoots = '/h/dev'; return { ok: true }; };
  await fill('projectRoots', '~/dev');
  await press(act('save'));
  assert.equal(sent('PUT /api/settings').length, 1);
  assert.equal(field('projectRoots').value, '/h/dev');
  assert.equal(bar(), null);
  assert.match(words('#toast'), /Saved/);
});

test('while a save waits, the form is fixed and nothing is sent twice', async (t) => {
  const wait = later();
  const { sent } = await open(t, { replies: { 'PUT /api/settings': wait.reply } });
  await fill('bdPath', '/opt/bd');
  await press(act('save'));
  assert.ok(field('bdPath').matches(':disabled'));
  assert.match(text(bar()), /Waiting for Touch ID…/);
  $('#s-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  assert.equal(sent('PUT /api/settings').length, 1);
  wait.go({ ok: true });
  await settle();
  assert.equal(field('bdPath').matches(':disabled'), false);
});

/** PUT /api/settings of the daemon itself, without a Touch ID gate. */
async function realPut(t) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const runner = createRunner({ db, extensions, spawnFn: fakeSpawn(), notifyFn: () => {} });
  const scheduler = createScheduler({ db, runner });
  const token = ensureToken();
  const server = createApp({ db, runner, scheduler, extensions, awake: null, token }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => { scheduler.stop(); server.closeAllConnections(); server.close(); db.close(); });
  return async (body) => {
    const res = await real.fetch(`http://127.0.0.1:${server.address().port}/api/settings`, {
      method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: await res.json() };
  };
}

test('what the server refuses stands at its field, in the units of the field', async (t) => {
  const put = await realPut(t);
  await open(t, { replies: { 'PUT /api/settings': put } });
  for (const [key, value, says] of [
    ['usagePollSec', '5', /^Must be 60-3600$/], ['beadsPollSec', '1', /^Must be 15-3600$/], ['softGraceMs', '9999', /^Must be 1-600$/],
    ['awakeResetLeadMin', '999', /^Must be 0-240$/], ['burstMinGapMin', '0', /^Must be 1-240$/],
    ['usageCritPct', '50', /^Must be above “Show as low at”$/], ['worktreeRoot', '', /^Cannot be empty/],
    ['claude.maxConcurrent', '2.5', /^Must be 1-8$/],
  ]) {
    await fill(key, value);
    await press(act('save'));
    await settle(60);
    assert.match(errOf(key), says, key);
    assert.equal(field(key).getAttribute('aria-invalid'), 'true');
    assert.equal(document.activeElement, field(key), `${key} has the focus`);
    assert.match(text(bar()), /^Not saved. 1 field needs a change/);
    assert.equal(field(key).value, value, 'what was typed stays');
    await press(act('undo'));
    assert.equal(errOf(key), '');
    assert.equal(field(key).hasAttribute('aria-invalid'), false);
  }
});

test('a number that is no number is not sent, nor one outside the limits of an extension', async (t) => {
  const { sent } = await open(t);
  await fill('awakeResetLeadMin', '');
  await fill('claude.maxConcurrent', '99');
  await press(act('save'));
  assert.equal(errOf('awakeResetLeadMin'), 'Type a number');
  assert.match(errOf('claude.maxConcurrent'), /at most 8/);
  assert.match(text(bar()), /2 fields need a change/);
  assert.equal(sent('PUT /api/settings').length, 0);
  await fill('awakeResetLeadMin', '5');
  assert.equal(errOf('awakeResetLeadMin'), '', 'typing takes the text away');
});

test('a refusal of no field, a cancelled Touch ID and no answer are said in the bar', async (t) => {
  const { world } = await open(t);
  await fill('bdPath', '/opt/bd');
  for (const [reply, says] of [
    [fail(400, { errors: ['the disk is <i>full</i>'] }), /the disk is <i>full<\/i>/],
    [fail(403, { error: 'no', code: 'approval_denied' }), /Touch ID was cancelled. Nothing was saved/],
    [fail(403, { error: 'no', code: 'approval_timeout' }), /Touch ID got no answer. Nothing was saved/],
  ]) {
    world.replies['PUT /api/settings'] = reply;
    await press(act('save'));
    assert.match(text(bar()), says);
    assert.equal(field('bdPath').value, '/opt/bd');
  }
  world.down = true;
  await press(act('save'));
  assert.match(text(bar()), /not known if this was saved/);
  world.down = false;
});

// ------------------------------------------------------------ leaving

test('leaving with unsaved values asks in the page', async (t) => {
  await open(t);
  await fill('beadsPollSec', '30');
  location.hash = '#today';
  await settle();
  assert.equal(location.hash, '#settings');
  assert.match(text(bar()), /Leave without saving\?/);
  assert.equal(document.activeElement, act('stay'));
  await press(act('stay'));
  assert.equal(field('beadsPollSec').value, '30');
  assert.ok(act('save'));
  location.hash = '#today';
  await settle();
  await press(act('leave'));
  assert.equal(words('#page'), 'Today');
});

test('closing the window warns only while something is unsaved', async (t) => {
  await open(t);
  const warns = () => { const ev = new window.Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; };
  assert.equal(warns(), false);
  await fill('beadsPollSec', '30');
  assert.equal(warns(), true);
});

// ------------------------------------------------------------ budget

test('both windows, and the last 24 hours with the line of the reserve', async (t) => {
  const { world, poll } = await open(t);
  assert.match(words('#s-five'), /^5-hour window ?Resets .*\d\d:\d\d ?46% used$/);
  assert.match(words('#s-week'), /^This week ?Resets .*\d\d:\d\d ?41% used$/);
  assert.equal($$('#s-day rect').length, 2);
  assert.match($('#s-day svg').getAttribute('aria-label'), /highest 61%/);
  const y = () => Number($('#s-day line').getAttribute('y1'));
  assert.equal(y(), 56 - 80 * 0.54);
  await fill('reserveFiveHourPct', '50');
  assert.equal(y(), 56 - 50 * 0.54, 'the line follows the slider');
  world.usage = usage({ windows: {}, available: false });
  await poll();
  assert.match(words('#s-five'), /Claude gave no reading. The limits below do nothing until it does ?not known/);
  assert.equal(field('reserveFiveHourPct').value, '50', 'a poll leaves the form alone');
});

test('the 24 hours: the highest of each hour, the latest at the right, nothing older', async () => {
  const { dayBars } = await import('../public/v3/pages/settings.js');
  const now = Date.parse('2026-12-29T12:00:00Z');
  const at = (h, pct) => ({ capturedAt: new Date(now - h * HOUR).toISOString(), windows: { five_hour: { percent: pct } } });
  const bars = dayBars([at(0, 5), at(0.5, 9), at(1.5, 0), at(23.9, 70), at(24.5, 99)], now);
  assert.equal(bars.length, 24);
  assert.deepEqual([bars[23], bars[22], bars[21], bars[0]], [9, 0, null, 70]);
});

test('Read now reads again, and says so when it is too soon', async (t) => {
  const { world } = await open(t);
  world.replies['POST /api/usage/refresh'] = () => { world.usage = usage({ windows: { five_hour: { percent: 52 } } }); return world.usage; };
  await press(act('read'));
  assert.match(words('#s-five'), /52% used/);
  world.replies['POST /api/usage/refresh'] = fail(429, { error: 'refreshed too recently', retryAfterSec: 41 });
  await press(act('read'));
  assert.match(words('#toast'), /41 seconds/);
});

// ------------------------------------------------------------ what works at once

test('keep awake is set at once, and a refusal puts it back', async (t) => {
  const { world, sent } = await open(t);
  const box = () => $('#s-awake select');
  const pick = async (v) => { box().value = v; box().dispatchEvent(new window.Event('change', { bubbles: true })); await settle(); };
  assert.equal(box().value, 'auto');
  world.replies['PUT /api/awake'] = { mode: 'timed', until: new Date(Date.now() + HOUR).toISOString(), active: true };
  await pick('60');
  assert.deepEqual(sent('PUT /api/awake'), [{ mode: 'timed', minutes: 60 }]);
  assert.match(box().selectedOptions[0].textContent, /^Until .*\d\d:\d\d$/);
  world.replies['PUT /api/awake'] = fail(400, { error: 'no such mode' });
  await pick('off');
  assert.match(box().selectedOptions[0].textContent, /^Until/);
  assert.match(words('#toast'), /no such mode/);
  assert.equal(bar(), null, 'it is no part of the form');
});

test('a LaunchBox without keep awake shows no row for it', async (t) => {
  await open(t, { replies: { 'GET /api/awake': fail(501, { error: 'awake not available' }) } });
  assert.equal($('#s-awake').hidden, true);
  assert.ok(field('softGraceMs'));
});

test('the look changes at once and follows the side bar', async (t) => {
  await open(t);
  const on = () => $$('#s-look [aria-pressed="true"]').map(text);
  assert.deepEqual(on(), ['Light']);
  await press($('#s-look [data-v="dark"]'));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(localStorage.getItem('lb-theme'), 'dark');
  assert.deepEqual(on(), ['Dark']);
  document.documentElement.dataset.theme = 'light';
  await settle();
  assert.deepEqual(on(), ['Light']);
});

// ------------------------------------------------------------ remove

const type = async (value) => { const n = $('#s-sure'); n.value = value; n.dispatchEvent(new window.Event('input', { bubbles: true })); await settle(0); };
const key = async (name) => { $('#s-sure').dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); await settle(); };

for (const [word, path, says] of [['cleanup', 'POST /api/cleanup', /cleared/], ['uninstall', 'POST /api/uninstall', /stops/]]) {
  test(`${word} needs the typed word, and is sent once`, async (t) => {
    const wait = later();
    const { sent } = await open(t, { replies: { [path]: wait.reply } });
    await press(danger(word));
    assert.equal($('.dlg').getAttribute('aria-modal'), 'true');
    assert.equal($('#s-sure').value, '', 'the word is never filled in');
    assert.equal(document.activeElement, $('#s-sure'));
    for (const no of ['', word.toUpperCase(), `${word}x`]) {
      await type(no);
      assert.equal(act('really').disabled, true);
      assert.equal(act('really').hasAttribute('data-mutating'), false, 'or main.js would switch it on');
      await key('Enter');
    }
    assert.equal(sent(path).length, 0);
    await type(word);
    assert.ok(act('really').hasAttribute('data-mutating'));
    await press(act('really'));
    assert.match(words('.dlg .ft'), /Waiting for Touch ID…/);
    await key('Enter');
    assert.equal(sent(path).length, 1);
    wait.go({ ok: true });
    await settle();
    assert.equal($('.dlg'), null);
    assert.match(words('#toast'), says);
  });
}

test('the questions say what the server deletes', async (t) => {
  await open(t);
  await press(danger('cleanup'));
  assert.match(words('.dlg'), /forgets your projects/, 'cleanupAll() deletes the projects table');
  await press(act('close'));
  await press(danger('uninstall'));
  assert.match(words('.dlg'), /data folder .*deleted/, 'removalScript() deletes the data folder');
  assert.doesNotMatch(words('.dlg'), /stays in/);
});

test('Escape and Cancel close the question, and the focus goes back', async (t) => {
  await open(t);
  await press(danger('cleanup'));
  await key('Escape');
  assert.equal($('.dlg'), null);
  assert.equal(document.activeElement, danger('cleanup'));
  await press(danger('cleanup'));
  await press(act('close'));
  assert.equal($('.dlg'), null);
});

test('a cancelled Touch ID keeps the question open and says that nothing was deleted', async (t) => {
  await open(t, { replies: { 'POST /api/cleanup': fail(403, { error: 'no', code: 'approval_denied' }) } });
  await press(danger('cleanup'));
  await type('cleanup');
  await press(act('really'));
  assert.match(words('.dlg'), /Touch ID was cancelled. Nothing was deleted/);
  assert.equal(act('really').disabled, false);
});

// ------------------------------------------------------------ the rest

test('each control that writes is marked, so it is off while LaunchBox does not answer', async (t) => {
  await open(t);
  await fill('beadsPollSec', '30');
  for (const n of [act('save'), act('read'), $('#s-awake select')]) assert.ok(n.hasAttribute('data-mutating'), n.outerHTML);
});

test('text from the server is text, never markup', async (t) => {
  const bad = '"><img src=x>';
  await open(t, {
    settings: { projectRoots: `</textarea>${bad}`, bdPath: bad, extensions: { claude: { claudePath: bad, maxConcurrent: 2 }, x: { k: bad } } },
    exts: [...EXTENSIONS, { id: 'x', name: `X${bad}`, settings: [{ key: 'k', label: `K${bad}`, hint: bad, type: 'text' }] }],
  });
  assert.equal($$('#page img').length, 0);
  assert.equal(field('bdPath').value, bad);
  assert.equal(field('x.k').value, bad);
  assert.equal(field('projectRoots').value, `</textarea>${bad}`);
});

test('a first read that fails shows no form, and can be tried again', async (t) => {
  const { world } = await open(t, { replies: { 'GET /api/settings': fail(500, { error: 'the disk is gone' }) } });
  assert.match(words('#page'), /The settings could not be read.*the disk is gone/);
  assert.equal($$('[data-key]').length, 0, 'blanks would be saved over the real values');
  delete world.replies['GET /api/settings'];
  await press(act('reload'));
  assert.ok(field('bdPath'));
});
