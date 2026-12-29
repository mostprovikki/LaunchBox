// The /v3 frame (claude-scheduler-6ei.8): the route, the addresses, the side bar, the
// one banner, the pause menu, the look. The page is the real index.html and the real
// main.js in jsdom; only the answers of LaunchBox are made up.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { tmpData, extensions } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { ensureToken } from '../lib/token.js';
import { openDb } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createAwake } from '../lib/awake.js';
import { createApp } from '../server.js';

// ---------------------------------------------------------------- the server

async function boot(t) {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const spawnFn = () => { throw new Error('no run should start in this suite'); };
  const runner = createRunner({ db, extensions, spawnFn, notifyFn: () => {}, admit: () => null });
  const scheduler = createScheduler({ db, runner, pause: null });
  const awake = createAwake({ db, runner, scheduler, pause: null, spawnFn });
  const app = createApp({ db, runner, scheduler, extensions, awake, token: ensureToken() });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('GET /v3 renders directly, not through a redirect', async (t) => {
  const base = await boot(t);
  const res = await fetch(`${base}/v3`, { redirect: 'manual' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.match(await res.text(), /src="\/v3\/main\.js"/);
  // `/` is still v2.
  assert.match(await (await fetch(`${base}/`)).text(), /src="\/v2\/main\.js"/);
});

test('every file the page asks for is there, with its own type', async (t) => {
  const base = await boot(t);
  const html = await (await fetch(`${base}/v3`)).text();
  const urls = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], `${base}/v3`));
  const cssUrl = urls.find((u) => u.pathname.endsWith('.css'));
  const css = await (await fetch(cssUrl)).text();
  const fonts = [...css.matchAll(/url\("([^"]+\.woff2)"\)/g)].map((m) => new URL(m[1], cssUrl));
  assert.equal(urls.length, 4);
  assert.equal(fonts.length, 5);
  const TYPES = { css: /text\/css/, js: /javascript/, svg: /svg/, woff2: /font\/woff2/ };
  for (const url of [...urls, ...fonts]) {
    assert.equal(url.origin, base);
    const res = await fetch(url, { redirect: 'manual' });
    assert.equal(res.status, 200, url.pathname);
    assert.match(res.headers.get('content-type'), TYPES[url.pathname.split('.').at(-1)], url.pathname);
    await res.arrayBuffer();
  }
});

// ------------------------------------------------------------------ the page

const PUBLIC = join(import.meta.dirname, '..', 'public');
const HTML = readFileSync(join(PUBLIC, 'v3', 'index.html'), 'utf8');
const THEME = readFileSync(join(PUBLIC, 'v3', 'assets', 'theme.js'), 'utf8');
const TOKEN = 'a'.repeat(64);

// The frame asks every 15 s. A page has a timer of its own, which no test here ticks.
let framePoll = null;
globalThis.setInterval = (fn, ms) => { if (ms === 15_000) framePoll = fn; return 0; };
const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

const at = (h, m = 0, days = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.toISOString(); };
const headroom = (five = 40, week = 20) => ({
  available: true, guard: { enforcing: true },
  windows: [
    { key: 'five_hour', percent: five, reservePct: 80, unknown: five == null, resetsAt: at(23, 59) },
    { key: 'seven_day', percent: week, reservePct: 95, unknown: week == null, resetsAt: at(6, 0, 3) },
  ],
});
const usual = () => ({
  today: { needs: { count: 3, items: [] } },
  overview: { headroom: headroom(), running: { runs: [{ runId: 'r1' }, { runId: 'r2' }] } },
  pause: { mode: 'off', until: null, stopping: [] },
  guards: { ok: true, approvedAt: at(1), changed: [], digest: 'd0' },
});

// One document for the whole file: ../v2/api.js keeps its state per process, and the
// frame's listeners sit on the document it was mounted in. open() puts it back to
// the start and asks LaunchBox again.
const world = { ...usual(), down: false, signedOut: false, sent: [], keys: [], reply: null };
let mounted = false;

async function open(hash = '', change = {}, theme = null) {
  if (!mounted) {
    const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
    globalThis.window = dom.window;
    for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
    globalThis.fetch = async (path, init = {}) => {
      world.keys.push(init.headers?.Authorization ?? null);
      if (world.down) throw new Error('down');
      const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
      if (world.signedOut) return answer(401, { error: 'no', code: 'token_invalid' });
      if (path === '/api/v2/visits') return answer(200, {}); // Today's own, see tests/v3-today.test.js
      if (init.method !== 'GET') {
        const sent = { method: init.method, path, body: JSON.parse(init.body) };
        world.sent.push(sent);
        const r = world.reply?.(sent);
        if (r) return answer(r.status, r.body);
        if (path === '/api/pause') {
          const { mode, minutes } = sent.body;
          world.pause = { mode, until: minutes ? new Date(Date.now() + minutes * 60_000).toISOString() : null, stopping: [] };
          return answer(200, world.pause);
        }
      }
      // What the other pages ask for, see their own tests.
      const own = { '/api/runs': { runs: [] }, '/api/jobs': { jobs: [] }, '/api/jobs/tokens': { byJob: {} }, '/api/extensions': { extensions: [] },
        '/api/projects': { projects: [], bd: null }, '/api/v2/inbox': { waiting: [], handedBack: [] },
        '/api/sessions': { sessions: [], root: '/x' }, '/api/sessions/s1': { session: null },
        '/api/settings': { usageShow: 'banner', reserveFiveHourPct: 80, reserveWeeklyPct: 95, extensions: {} }, '/api/usage': { windows: {} }, '/api/usage/history': { snapshots: [] }, '/api/awake': { mode: 'off', until: null, active: false } }[path.split('?')[0]];
      if (own) return answer(200, own);
      const key = { '/api/v2/today': 'today', '/api/v2/overview': 'overview', '/api/pause': 'pause', '/api/v2/guards': 'guards' }[path];
      assert.ok(key, `the frame asked for ${path}`);
      return world[key] == null ? answer(500, { error: 'no answer' }) : answer(200, world[key]);
    };
  }
  Object.assign(world, usual(), { down: false, signedOut: false, sent: [], keys: [], reply: null }, change);
  localStorage.clear();
  if (theme) localStorage.setItem('lb-theme', theme);
  window.eval(THEME);
  history.replaceState(null, '', `/v3${hash}`);
  if (!mounted) {
    mounted = true;
    await import('../public/v3/main.js');
  } else {
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    window.dispatchEvent(new window.Event('hashchange'));
    framePoll();
  }
  await tick();
}
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const words = (s) => $(s).textContent.replace(/\s+/g, ' ').trim();
const click = async (node) => { assert.ok(node, 'the control is there'); node.click(); await tick(); };
const poll = async () => { framePoll(); await tick(); };
// Today opens with the answer, not with its name.
const pageName = () => ($('#page #t-head') ? 'Today' : $('h1').textContent);
const go = async (hash) => { location.hash = hash; await tick(); };

test('a cold address with the key: it is stored, removed, and sent with the first request', async () => {
  // First on purpose: only the first open() loads main.js.
  await open(`#runs/r9&token=${TOKEN}`);
  assert.equal(localStorage.getItem('cs.token'), TOKEN);
  assert.equal(location.hash, '#runs/r9');
  assert.equal($('h1').textContent, 'Runs');
  assert.ok(world.keys.length >= 4);
  assert.deepEqual([...new Set(world.keys)], [`Bearer ${TOKEN}`]);
});

test('the side bar: six pages, the count that needs you, what runs, search', async () => {
  await open();
  assert.deepEqual($$('#side .nav a').map((a) => a.querySelector('.t').textContent), ['Today', 'Runs', 'Jobs', 'Projects', 'Sessions', 'Settings']);
  assert.equal($('#side .n.hot').textContent, '3');
  assert.equal($('#side a[href="#today"]').getAttribute('aria-label'), 'Today, 3 need you');
  assert.equal($('#side a[href="#runs"] .n').textContent, '2');
  assert.equal($('#side .find').getAttribute('aria-label'), 'Search or do');
  assert.equal(words('.state-btn'), 'On schedule');
  assert.equal($('.banner'), null);

  world.today = { needs: { count: 0, items: [] } };
  await poll();
  assert.equal($('#side .n.hot'), null, 'no 0');
});

test('a poll changes the side bar in place: the same controls, new numbers, and the focus stays', async () => {
  await open('#runs', { today: { needs: { count: 0, items: [] } } });
  const before = { links: $$('#side .nav a'), state: $('.state-btn'), find: $('#side .find') };
  before.links[1].focus();
  world.today = { needs: { count: 12, items: [] } };
  world.overview = { headroom: headroom(41, 21), running: { runs: [] } };
  world.pause = { mode: 'hold', until: null };
  await poll();
  assert.equal($('#side .n.hot').textContent, '12');
  assert.equal($('#side a[href="#runs"] .n'), null, 'what is over is gone');
  assert.equal(words('.state-btn'), 'Paused');
  assert.equal($('.state-btn').getAttribute('aria-label'), 'Paused. Pause or resume');
  assert.match(words('#side .bud'), /41%.*21%/);
  $$('#side .nav a').forEach((a, i) => assert.equal(a, before.links[i], 'the same link'));
  assert.equal($('.state-btn'), before.state);
  assert.equal($('#side .find'), before.find);
  assert.equal(document.activeElement, before.links[1]);
  assert.equal($$('#side .nav a').length, 6);
  // A part that goes away does not leave its neighbour's words behind.
  await go('#today');
  assert.equal($('#side .bud'), null);
  assert.deepEqual($$('#side .foot > *').map((n) => n.dataset.act), ['theme', 'menu']);
});

test('each page says its own name, and the side bar and the title follow', async () => {
  await open();
  for (const [hash, name] of [['#runs', 'Runs'], ['#jobs', 'Jobs'], ['#projects', 'Projects'], ['#sessions', 'Sessions'], ['#settings', 'Settings'], ['#today', 'Today']]) {
    await go(hash);
    assert.equal(pageName(), name);
    assert.deepEqual($$('#side [aria-current="page"]').map((a) => a.getAttribute('href')), [hash]);
    assert.ok(document.title.startsWith(name));
    assert.equal($('#main').className, name === 'Today' ? 'day' : 'striped');
  }
});

test('old addresses and unknown ones', async () => {
  await open();
  const { parseHash } = await import('../public/v3/router.js');
  const where = (hash) => { const { route, id } = parseHash(hash); return [route, id]; };
  assert.deepEqual(where(''), ['today', null]);
  assert.deepEqual(where('#overview'), ['today', null]);
  assert.deepEqual(where('#inbox'), ['today', null]);
  assert.deepEqual(where('#review/p1'), ['today', 'p1']);
  assert.deepEqual(where('#project/p1'), ['projects', 'p1']);
  assert.deepEqual(where('#session/s1'), ['sessions', 's1']);
  assert.deepEqual(where('#project?id=p%201'), ['projects', 'p 1'], 'the form v2 wrote');
  assert.deepEqual(where('#runs/a%2Fb'), ['runs', 'a/b']);
  assert.deepEqual(where('#runs/%'), ['runs', '%'], 'a broken escape is no error');
  assert.deepEqual(where('#nothing/x'), ['today', null]);
  assert.deepEqual(where('#constructor'), ['today', null]);
  assert.equal(parseHash('#runs?job=j1').query.get('job'), 'j1');
  for (const [hash, name] of [['#project/p1', 'Projects'], ['#session/s1', 'Sessions'], ['#review/p1', 'Today'], ['#inbox', 'Today']]) {
    await go(hash);
    assert.equal(pageName(), name, hash);
  }
});

test('a page is told when the reader leaves it, also when it was still loading', async () => {
  await open('#today');
  const { registerRoute } = await import('../public/v3/router.js');
  const log = [];
  let finish;
  registerRoute('probe', ({ id }) => { log.push(`draw ${id}`); return () => log.push(`stop ${id}`); });
  registerRoute('slow', () => new Promise((r) => { finish = () => r(() => log.push('stop slow')); }));
  await go('#probe/1');
  await go('#probe/2');
  await go('#slow');
  await go('#today');
  assert.deepEqual(log, ['draw 1', 'stop 1', 'draw 2', 'stop 2']);
  finish();
  await tick();
  assert.equal(log.at(-1), 'stop slow');
});

test('the budget is on every page but Today, and an unknown one is not 0%', async () => {
  await open('#today');
  assert.equal($('#side .bud'), null);
  await go('#runs');
  assert.equal(words('.bud'), '5-hour window40%This week20%');
  assert.equal($('.bud .meter i').style.width, '40%');
  assert.equal($('.bud .meter u').style.left, '80%');
  world.overview = { ...world.overview, headroom: headroom(null, 20) };
  await poll();
  assert.equal(words('.bud'), '5-hour windownot knownThis week20%');
});

test('the state button says why nothing starts', async () => {
  const over = (five, week, guard = {}) => { const h = headroom(five, week); return { headroom: { ...h, guard: { enforcing: true, ...guard } }, running: { runs: [] } }; };
  await open('', { overview: over(80, 20) });
  assert.equal(words('.state-btn'), 'Waits until 23:59');
  await open('', { overview: over(80, 95) });
  assert.match(words('.state-btn'), /^Waits until \w+day 06:00$/, 'the one that ends last');
  await open('', { overview: over(99, 99, { enforcing: false }) });
  assert.equal(words('.state-btn'), 'On schedule', 'the guard is off, so nothing waits');
  await open('', { pause: { mode: 'hold', until: at(23, 59) } });
  assert.equal(words('.state-btn'), 'Paused until 23:59');
});

test('the pause menu: hold, pause and stop, each with what it does', async () => {
  const cases = [['hold', 'Hold the schedule', 'The schedule is on hold.'], ['soft', 'Pause', 'Paused.'], ['hard', 'Stop everything now', 'Everything stopped.']];
  for (const [mode, title, said] of cases) {
    await open();
    assert.equal($('.menu'), null);
    await click($('.state-btn'));
    assert.equal($('.state-btn').getAttribute('aria-expanded'), 'true');
    assert.ok($('.menu').contains(document.activeElement), 'the focus is in the menu');
    assert.match(words('.menu'), /2 runs will finish the step and stop.*2 runs will stop at once and lose the step/);
    const item = $(`.menu [data-v="${mode}"]`);
    assert.equal(item.querySelector('b').textContent, title);
    await click(item);
    assert.deepEqual(world.sent, [{ method: 'PUT', path: '/api/pause', body: { mode } }]);
    assert.equal($('.menu'), null);
    assert.equal(words('#toast'), said);
    assert.equal(words('.state-btn'), 'Paused');
  }
});

test('pause until a time sends minutes, and tomorrow is eight in the morning', async () => {
  await open();
  await click($('.state-btn'));
  const until = $$('.menu [data-act="pause-until"]');
  assert.equal(until.length, 3);
  assert.equal(until[2].textContent, '08:00 tomorrow');
  await click(until[0]);
  assert.deepEqual(world.sent[0].body, { mode: 'soft', minutes: 60 });
  await click($('.state-btn'));
  await click($$('.menu [data-act="pause-until"]')[1]);
  assert.deepEqual(world.sent[1].body, { mode: 'soft', minutes: 180 });
  await click($('.state-btn'));
  await click($$('.menu [data-act="pause-until"]')[2]);
  const end = new Date(Date.now() + world.sent[2].body.minutes * 60_000);
  assert.ok(Math.abs(end - new Date(at(8, 0, 1))) <= 60_000, `ends ${end}`);
  assert.match(words('.banner'), /^Paused until tomorrow (08:00|07:59)\. 2 runs will finish the step and stop\. Nothing new starts\./);
});

test('while paused: the bar says what that means, and Resume ends it', async () => {
  await open('', { pause: { mode: 'hold', until: null } });
  assert.match(words('.banner'), /^Paused\. Jobs and beads do not start by themselves\. You can still start a job\./);
  assert.equal($('.banner').getAttribute('role'), 'status');
  await click($('.state-btn'));
  assert.deepEqual($$('.menu .m b').map((b) => b.textContent), ['Resume']);
  await click($('.menu .m'));
  assert.deepEqual(world.sent[0].body, { mode: 'off' });
  assert.equal($('.banner'), null);

  await open('', { pause: { mode: 'hard', until: null }, overview: { headroom: headroom(), running: { runs: [] } } });
  assert.match(words('.banner'), /^Paused\. Nothing starts until you resume\./);
  await click($('.banner [data-act="resume"]'));
  assert.deepEqual(world.sent[0].body, { mode: 'off' });
  assert.equal(words('#toast'), 'On schedule again.');
});

test('a pause that is refused says so and changes nothing', async () => {
  await open('', { reply: () => ({ status: 400, body: { error: 'no such mode' } }) });
  await click($('.state-btn'));
  await click($('.menu [data-v="soft"]'));
  assert.equal(words('#toast'), 'no such mode');
  assert.equal(words('.state-btn'), 'On schedule');
});

test('Escape and a click outside close the menu; the control clicked outside still works', async () => {
  await open();
  await click($('.state-btn'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal($('.menu'), null);
  assert.equal(document.activeElement, $('.state-btn'), 'the focus is back');
  await click($('.state-btn'));
  await click($('[data-act="theme"]'));
  assert.equal($('.menu'), null);
  assert.equal(document.documentElement.dataset.theme, 'dark');
});

test('light unless dark was chosen, and the choice is the one v2 stores', async () => {
  await open();
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(words('[data-act="theme"]'), 'Switch to dark');
  await click($('[data-act="theme"]'));
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(localStorage.getItem('lb-theme'), 'dark');
  assert.equal(words('[data-act="theme"]'), 'Switch to light');
  await open('', {}, 'dark');
  assert.equal(document.documentElement.dataset.theme, 'dark');
  await click($('[data-act="theme"]'));
  assert.equal(localStorage.getItem('lb-theme'), 'light');
});

test('LaunchBox not answering: the bar, the last answer stays, what writes is off and says why', async () => {
  await open('#runs', { pause: { mode: 'hold', until: null } });
  const mine = document.createElement('button');
  mine.setAttribute('data-mutating', '');
  mine.setAttribute('data-tip', 'Its own words');
  $('#page').append(mine);
  world.down = true;
  await poll();
  assert.match(words('.banner'), /^LaunchBox is not answering\. You see what it said at \d\d:\d\d\. Runs may still be going\./);
  assert.equal($('.banner').getAttribute('role'), 'alert');
  assert.equal(words('.state-btn'), 'Not answering');
  assert.equal($('#side .n.hot').textContent, '3');
  assert.deepEqual([mine.disabled, mine.dataset.tip], [true, 'LaunchBox is not answering.']);

  // Drawn while it is down: off from the start.
  await click($('.state-btn'));
  const items = $$('.menu [data-mutating]');
  assert.equal(items.length, 4);
  for (const b of items) assert.deepEqual([b.disabled, b.dataset.tip], [true, 'LaunchBox is not answering.']);
  await click(items[0]);
  assert.deepEqual(world.sent, []);

  await click($('[data-act="retry"]'));
  assert.equal(words('#toast'), 'LaunchBox is not answering.');
  world.down = false;
  await click($('[data-act="retry"]'));
  assert.equal(words('#toast'), 'LaunchBox answers again.');
  assert.deepEqual([mine.disabled, mine.dataset.tip], [false, 'Its own words']);
  assert.match(words('.banner'), /^Paused\./);
});

test('signed out: the bar and the command that helps', async () => {
  await open('', { signedOut: true });
  assert.match(words('.banner'), /^This page is signed out\. Open it again from a terminal: launchbox open/);
  assert.equal(words('.state-btn'), 'Signed out');
  assert.equal($('.banner [data-act="copy"]').dataset.v, 'launchbox open');
  assert.equal($('.banner [data-act="copy"]').disabled, false);
});

const CHANGED = { ok: false, approvedAt: at(1), changed: ['lib/run-profile.js'], digest: 'd1' };

test('changed limits: the words of v2, before a pause, and the digest that was shown', async () => {
  await open('', { guards: CHANGED, pause: { mode: 'hold', until: null } });
  assert.match(words('.banner'), /^No bead can start\. LaunchBox’s own limits changed since you approved them: lib\/run-profile\.js\. If you did not expect that, look at the change first\. ?Approve$/);
  const button = $('[data-act="approve-guards"]');
  assert.ok(button.hasAttribute('data-mutating'));
  button.focus();
  await poll();
  assert.equal($('[data-act="approve-guards"]'), button, 'a poll with nothing new leaves it alone');
  assert.equal(document.activeElement, button);
  world.reply = () => { world.guards = { ...CHANGED, ok: true, changed: [] }; return { status: 200, body: world.guards }; };
  await click(button);
  assert.deepEqual(world.sent, [{ method: 'POST', path: '/api/v2/guards/approve', body: { digest: 'd1' } }]);
  assert.match(words('.banner'), /^Paused\./, 'the bar it covered is back');
});

test('changed limits: denied keeps the button, many files are counted, the first time says so', async () => {
  await open('', { guards: CHANGED, reply: () => ({ status: 403, body: { error: 'denied', code: 'approval_denied' } }) });
  await click($('[data-act="approve-guards"]'));
  assert.match(words('#toast'), /^You denied the approval/);
  assert.deepEqual([$('[data-act="approve-guards"]').textContent, $('[data-act="approve-guards"]').disabled], ['Approve', false]);
  world.guards = { ...CHANGED, changed: ['lib/<b>.js', 'b.js', 'c.js', 'd.js', 'e.js'], digest: 'd2' };
  await poll();
  assert.match(words('.banner'), /lib\/<b>\.js, b\.js, c\.js and 2 more\./, 'names are text, not markup');
  world.guards = { ok: false, approvedAt: null, changed: [], digest: 'd3' };
  await poll();
  assert.match(words('.banner'), /need your approval once\./);
});

test('one read that fails takes nothing else with it', async () => {
  await open();
  world.today = null;
  world.pause = { mode: 'soft', until: null };
  await poll();
  assert.equal($('#side .n.hot').textContent, '3', 'the last count stays');
  assert.equal(words('.state-btn'), 'Paused');
});

test('the words of data-tip show for the mouse and for the keyboard, as text', async () => {
  await open('#runs');
  const mine = document.createElement('button');
  mine.setAttribute('data-tip', '<i>Why</i>');
  $('#page').append(mine);
  const tip = $('#tip');
  mine.focus();
  assert.deepEqual([tip.hidden, tip.textContent], [false, '<i>Why</i>']);
  mine.blur();
  assert.equal(tip.hidden, true);
  mine.dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  assert.equal(tip.hidden, false);
  $('#page').dispatchEvent(new window.Event('pointerover', { bubbles: true }));
  assert.equal(tip.hidden, true);
});

test('Cmd+K and the search button open what was given to onSearch', async () => {
  await open();
  // main.js gives it the search box, see tests/v3-dialogs.test.js.
  const { onSearch } = await import('../public/v3/chrome.js');
  onSearch(null);
  await click($('[data-act="search"]'));
  assert.equal(words('#toast'), 'Search is not ready yet.');
  let opened = 0;
  onSearch(() => { opened++; });
  await click($('[data-act="search"]'));
  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'k', metaKey: true, cancelable: true }));
  assert.equal(opened, 2);
  onSearch(null);
});
