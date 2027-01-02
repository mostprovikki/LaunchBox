// The Projects page of /v3 (claude-scheduler-6ei.13): which beads LaunchBox does by itself,
// in which order, which wait for a person, and what may be done in each state. Answers have
// the shape of GET /api/projects, /ready-all, /api/v2/inbox and /api/jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { settle } from './helpers.js';

const PAGE = '<!doctype html><html data-theme="light"><body><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
window.confirm = () => { throw new Error('the page must not call confirm()'); };
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));

// ------------------------------------------------------------ the data
const at = (h, m = 0, days = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.toISOString(); };
const project = (id, o = {}) => ({
  id, name: id, path: `/code/${id}`, state: 'active', heldAt: null, phoneMayUnhold: false, lastPollAt: at(8, 41), lastError: null,
  config: { enabled: true, autoLabel: 'unattended', cwd: '.', maxConcurrent: 1, gates: 'npm test', linkFromMain: [], defaults: { timeoutMin: 30, permMode: 'auto' } },
  configErrors: [], reasons: [], warnings: [], busyStreak: 0, ready: { count: 2, at: at(8, 41) }, leases: { held: 0 }, ...o,
});
const b = (id, title, o = {}) => ({ id, title, priority: 2, given: false, fit: 'unjudged', why: null, ...o });
const BEADS = [
  b('td-19', 'Show an error', { priority: 3, given: true, fit: 'good' }), b('td-22', 'Sort species', { fit: 'good' }),
  b('td-20', 'Remove the exporter', { priority: 1, given: true }), b('td-23', 'Search partial names'),
  b('td-24', 'Pick a new name', { fit: 'you', why: 'It asks for your choice' }),
];
const jobOf = (beadId, status, o = {}) => ({
  id: `j-${beadId}`, name: `tidepool: ${beadId}`, params: { _projectId: 'tidepool', _beadId: beadId, _beadTitle: `Title of ${beadId}` }, lastRun: { id: `r-${beadId}`, status }, ...o,
});
const TRIAGE = { mode: 'off', shadowResults: 0, shadowNeeded: 20 };
const fail = (status, body) => ({ status, body });
const NO_ROUTE = fail(404, '<pre>Cannot GET</pre>'); // what Express says for an address it does not know

// ------------------------------------------------------------ the page
let copies = 0;
/** `replies`: "METHOD path" -> a body, a fail(), or a function of the sent body. */
async function open(t, projects, { hash = '#projects/tidepool', beads = BEADS, taken = [], inbox = {}, jobs = [], bd = { path: 'bd', version: '1.1.0', error: null }, replies = {}, narrow = false } = {}) {
  const world = { projects, beads, taken, inbox: { waiting: [], handedBack: [], ...inbox }, jobs, bd, triage: { ...TRIAGE }, replies, down: false };
  const calls = [];
  const timers = new Map();
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  window.matchMedia = () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} });
  globalThis.fetch = async (path, init) => {
    const name = `${init.method} ${path}`;
    const body = init.body && JSON.parse(init.body);
    calls.push({ name, body });
    if (world.down) throw new TypeError('refused');
    let out;
    if (name in world.replies) out = world.replies[name];
    else if (name === 'GET /api/projects') out = { projects: world.projects, bd: world.bd, roots: [], pollSec: 60 };
    else if (name === 'GET /api/v2/inbox') out = world.inbox;
    else if (name === 'GET /api/jobs') out = { jobs: world.jobs };
    else if (/^GET \/api\/v2\/projects\/[^/]+\/ready-all$/.test(name)) out = { beads: world.beads, taken: world.taken };
    else if (/^GET \/api\/v2\/projects\/[^/]+\/triage$/.test(name)) out = world.triage;
    assert.ok(out, `the page asked for ${name}`);
    if (typeof out === 'function') out = await out(body);
    const status = out.body ? out.status : 200;
    const sent = out.body ?? out;
    return { ok: status < 400, status, text: async () => (typeof sent === 'string' ? sent : JSON.stringify(sent)) };
  };
  $('#toast').innerHTML = '';
  $('#page').innerHTML = '';
  history.replaceState(null, '', `/v3${hash}`);
  // The real router, a new one for each test, so an address does what it does in the app.
  const n = ++copies;
  let onHash = null;
  const listen = window.addEventListener;
  window.addEventListener = (name, fn, ...more) => { if (name === 'hashchange') onHash = fn; listen.call(window, name, fn, ...more); };
  const router = await import(`../public/v3/router.js?projects=${n}`);
  window.addEventListener = listen;
  const { default: page } = await import(`../public/v3/pages/projects.js?projects=${n}`);
  router.registerRoute('projects', page);
  router.registerRoute('today', (_, host) => { host.innerHTML = '<h1>Today</h1>'; });
  router.startRouter();
  t.after(async () => {
    location.hash = '#today';
    await settle();
    assert.equal(words('#page'), 'Today');
    window.removeEventListener('hashchange', onHash);
    Object.assign(globalThis, real);
    assert.equal(timers.size, 0, 'the page leaves no timer behind');
  });
  await settle();
  return {
    calls, world,
    wrote: () => calls.filter((c) => !c.name.startsWith('GET ')),
    count: (name) => calls.filter((c) => c.name === name).length,
    poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); },
    go: async (to) => { location.hash = to; await settle(); },
  };
}

const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => p, go }; };
const press = async (node) => { assert.ok(node, 'the control is there'); node.focus(); node.click(); await settle(); };
const act = (name, v) => $$(`[data-act="${name}"]`).find((n) => v === undefined || n.dataset.v === v) ?? null;
const group = (title) => $$('.gh').find((n) => n.querySelector('h3').textContent === title);
const groupNames = () => $$('.gh h3').map((n) => n.textContent);
/** The bead ids under a heading, in the order they are shown. */
const ids = (title) => (group(title) ? [...group(title).nextElementSibling.querySelectorAll('.bead')].map((n) => n.dataset.bead) : null);
const bead = (id) => $$('.bead').find((n) => n.dataset.bead === id);
const problem = (key) => $(`[data-problem="${key}"]`);
const menu = async () => { await press(act('menu')); return $$('.menu .m').map((n) => text(n.querySelector('b'))); };

// ------------------------------------------------------------ what may start by itself

test('a project that is not activated offers no run by itself', async (t) => {
  const { wrote } = await open(t, [project('tidepool', { state: 'pending', ready: { count: null, at: null } })]);
  assert.equal(group('LaunchBox will do these'), undefined);
  assert.deepEqual(ids('Given to LaunchBox'), ['td-19', 'td-20']);
  assert.match(text(group('Given to LaunchBox')), /nothing starts until you activate the project/);
  // Activating and giving are two decisions: the one never stands beside the other.
  assert.ok(act('activate'));
  assert.equal(act('give'), null);
  assert.deepEqual(ids('Good for LaunchBox'), ['td-22'], 'but it says what LaunchBox could do');
  assert.deepEqual(wrote(), []);
});

test('an active project: each bead stands once, in the group that says what happens to it', async (t) => {
  await open(t, [project('tidepool')], {
    beads: [...BEADS, b('td-15', 'Slow query', { given: true, fit: 'good' }), b('td-16', 'Both', { given: true })],
    inbox: {
      handedBack: [{ kind: 'handed-back', projectId: 'tidepool', beadId: 'td-15', title: 'Slow query' }, { kind: 'stranded', projectId: 'tidepool', beadId: 'td-11', title: 'Icons' },
        { kind: 'handed-back', projectId: 'other', beadId: 'ot-1', title: 'Not here' }, { kind: 'handed-back', projectId: 'tidepool', beadId: 'td-16', title: 'Both' }],
      waiting: [{ projectId: 'tidepool', beadId: 'td-9', title: 'Undo', handedBack: { kind: 'handed-back' } }, { projectId: 'tidepool', beadId: 'td-8', title: 'Merge me' }],
    },
    jobs: [jobOf('td-18', 'running'), jobOf('td-16', 'queued'), jobOf('td-3', 'ok'), jobOf('x-1', 'running', { params: { _projectId: 'other', _beadId: 'x-1' } }), jobOf('n', 'running', { params: {} })],
  });
  assert.deepEqual(groupNames(), ['Handed back to you', 'Running', 'LaunchBox will do these', 'Good for LaunchBox', 'Not judged yet', 'Need you']);
  assert.deepEqual(ids('Handed back to you'), ['td-15', 'td-11', 'td-9']);
  assert.deepEqual(ids('Running'), ['td-18', 'td-16']);
  assert.deepEqual(ids('Good for LaunchBox'), ['td-22']);
  assert.deepEqual(ids('Not judged yet'), ['td-23']);
  assert.deepEqual(ids('Need you'), ['td-24']);
  assert.match(text(bead('td-24')), /It asks for your choice/);
  // The poller takes them as bd lists them. Sorting by priority here would show another order.
  assert.deepEqual(ids('LaunchBox will do these'), ['td-19', 'td-20']);
  assert.match(text(group('LaunchBox will do these')), /2 ?in this order/);
  assert.equal(bead('td-15').querySelector('a').getAttribute('href'), '#today');
  assert.equal(bead('td-18').querySelector('a').getAttribute('href'), '#runs/r-td-18');
  assert.equal(bead('td-24').querySelector('button,a'), null);
  // No route tells which beads wait for another one, so the page says where to see them.
  assert.match(words('#p-beads'), /Beads that wait for another bead are not listed here/);
});

test('only an active project that is not on hold offers to give a bead; taking back always goes', async (t) => {
  for (const [name, o, title, give] of [
    ['active', {}, 'LaunchBox will do these', 2],
    ['on hold', { heldAt: at(7) }, 'Given to LaunchBox', 0],
    ['paused', { state: 'paused' }, 'Given to LaunchBox', 0],
    ['stopped by an error', { state: 'error', lastError: 'x' }, 'Given to LaunchBox', 0],
    ['not activated', { state: 'pending' }, 'Given to LaunchBox', 0],
  ]) {
    await t.test(name, async (t2) => {
      await open(t2, [project('tidepool', o)]);
      assert.deepEqual(ids(title), ['td-19', 'td-20']);
      assert.equal($$('[data-act="give"]').length, give);
      assert.equal($$('[data-act="take-back"]').length, 2);
      assert.ok(!(act('activate') && act('give')));
    });
  }
});

test('a bead that was given although it needs a person says so', async (t) => {
  await open(t, [project('tidepool')], { beads: [b('td-1', 'Choose', { given: true, fit: 'you', why: 'a choice' })] });
  assert.match(text(bead('td-1')), /It says that it needs you: a choice/);
});

test('long groups are cut, and one tap shows the rest', async (t) => {
  const many = Array.from({ length: 9 }, (_, i) => b(`td-${i}`, `Bead ${i}`, { fit: i < 5 ? 'you' : 'good' }));
  const { poll } = await open(t, [project('tidepool')], { beads: many });
  assert.deepEqual([ids('Need you').length, ids('Good for LaunchBox').length], [3, 4]);
  await press(act('more'));
  await poll();
  assert.equal(ids('Need you').length, 5);
});

test('what a session has taken is a group of its own: who, since when, and nothing to press', async (t) => {
  const bad = '<img src=x onerror=alert(1)>';
  await open(t, [project('tidepool')], { taken: [
    { id: 'td-40', title: 'Undo works', holder: 'claude:Editor@wG:p8', since: at(9) },
    { id: 'td-41', title: bad, holder: bad, since: null },
  ] });
  assert.deepEqual(ids('Taken'), ['td-40', 'td-41']);
  assert.match(text(bead('td-40')), /Undo works ?Claude in Editor, since .*\d\d:\d\d$/);
  assert.match(text(bead('td-41')), /<img src=x onerror=alert\(1\)>$/);
  assert.equal($$('#p-beads img').length, 0);
  assert.equal(bead('td-40').querySelector('button,a'), null);
});

// ------------------------------------------------------------ give and take back

test('give: it waits for Touch ID, a refusal leaves the bead, an answer moves it', async (t) => {
  const PUT = 'PUT /api/v2/projects/tidepool/beads/td-22/given';
  const wait = later();
  const { wrote, world, poll } = await open(t, [project('tidepool')], { replies: { [PUT]: wait.reply } });
  await press(act('give', 'td-22'));
  assert.deepEqual(wrote(), [{ name: PUT, body: { on: true } }]);
  assert.match(text(bead('td-22')), /Waiting for Touch ID…/);
  assert.equal(bead('td-22').querySelector('button').disabled, true);
  assert.equal(bead('td-22').querySelector('[data-mutating]'), null, 'or the sweep would switch it on');
  await poll();
  assert.match(text(bead('td-22')), /Waiting for Touch ID…/, 'a poll leaves it alone');
  wait.go(fail(403, { code: 'approval_denied', error: 'no' }));
  await settle();
  assert.deepEqual(ids('Good for LaunchBox'), ['td-22']);
  assert.equal(words('#toast'), 'Touch ID was cancelled. Nothing was given.');
  assert.equal(document.activeElement, act('give', 'td-22'));

  world.replies[PUT] = () => { world.beads = BEADS.map((x) => (x.id === 'td-22' ? { ...x, given: true } : x)); return { ok: true, given: true }; };
  await press(act('give', 'td-22'));
  assert.deepEqual(ids('LaunchBox will do these'), ['td-19', 'td-22', 'td-20']);
  assert.equal(document.activeElement, act('take-back', 'td-22'));
});

test('take back needs no question, and a refusal says why', async (t) => {
  const PUT = 'PUT /api/v2/projects/tidepool/beads/td-19/given';
  const { wrote, world } = await open(t, [project('tidepool')], { replies: { [PUT]: fail(503, { code: 'busy', error: 'x', busy: true }) } });
  await press(act('take-back', 'td-19'));
  assert.equal(words('#toast'), 'The beads are in use by another program. Try again in a minute.');
  assert.deepEqual(ids('LaunchBox will do these'), ['td-19', 'td-20']);
  world.replies[PUT] = () => { world.beads = BEADS.slice(1); return { ok: true, given: false }; };
  await press(act('take-back', 'td-19'));
  assert.deepEqual(wrote().map((c) => c.body), [{ on: false }, { on: false }]);
  assert.deepEqual(ids('LaunchBox will do these'), ['td-20']);
});

test('an answer that was on its way when a bead was given does not undo it', async (t) => {
  const slow = later();
  const READY = 'GET /api/v2/projects/tidepool/ready-all';
  const { world, poll } = await open(t, [project('tidepool')], { replies: { 'PUT /api/v2/projects/tidepool/beads/td-22/given': { ok: true } } });
  world.replies[READY] = slow.reply;
  await poll();
  await press(act('give', 'td-22'));
  delete world.replies[READY];
  world.beads = BEADS.map((x) => (x.id === 'td-22' ? { ...x, given: true } : x));
  const drawn = [];
  const eye = new MutationObserver(() => drawn.push(ids('Good for LaunchBox')));
  eye.observe($('#p-beads'), { childList: true });
  slow.go({ beads: BEADS });
  await settle();
  eye.disconnect();
  assert.ok(drawn.every((x) => x === null), 'the old answer is never drawn');
  assert.ok(ids('LaunchBox will do these').includes('td-22'));
});

test('without the route to give, the beads can only be read', async (t) => {
  for (const reply of [NO_ROUTE, fail(501, { error: 'not available' })]) {
    await t.test(String(reply.status), async (t2) => {
      await open(t2, [project('tidepool')], { replies: {
        'GET /api/v2/projects/tidepool/ready-all': reply,
        'GET /api/projects/tidepool/ready': { beads: [{ id: 'td-19', title: 'Show an error', labels: ['unattended'] }], busy: false, reasons: [] },
      } });
      assert.deepEqual(groupNames(), ['LaunchBox will do these']);
      assert.deepEqual([act('give'), act('take-back')], [null, null]);
    });
  }
});

// ------------------------------------------------------------ activate

test('activate says what it allows before Touch ID asks', async (t) => {
  const wait = later();
  const config = { enabled: true, autoLabel: 'night', cwd: 'app', maxConcurrent: 2, gates: 'npm run check', linkFromMain: ['.venv'], defaults: { timeoutMin: 45, permMode: 'acceptEdits' } };
  const { wrote, world } = await open(t, [project('tidepool', { state: 'pending', config })], { replies: { 'PUT /api/projects/tidepool': wait.reply } });
  const card = words('.act-card');
  for (const want of ['Let LaunchBox work here by itself?', 'Nothing reaches main without you', 'edit files, and run the checks', 'night', 'npm run check', 'app', '.venv', '45 minutes', '2 beads are given to LaunchBox already', '2 at a time']) {
    assert.ok(card.includes(want), want);
  }
  assert.deepEqual(wrote(), [], 'nothing is sent before the button');
  await press(act('activate'));
  assert.deepEqual(wrote(), [{ name: 'PUT /api/projects/tidepool', body: { state: 'active' } }]);
  assert.match(words('.act-card'), /Waiting for Touch ID…/);
  world.projects = [project('tidepool', { config })];
  wait.go({ project: world.projects[0], reasons: ['the schedule is paused (soft)'], warnings: [] });
  await settle();
  assert.equal($('.act-card'), null);
  assert.equal(words('#toast'), 'tidepool is active, but nothing starts yet. the schedule is paused (soft).');
  assert.ok(group('LaunchBox will do these'));
});

test('a cancelled activation changes nothing', async (t) => {
  await open(t, [project('tidepool', { state: 'pending' })], { replies: { 'PUT /api/projects/tidepool': fail(403, { code: 'approval_denied', error: 'no' }) } });
  await press(act('activate'));
  assert.equal(words('#toast'), 'Touch ID was cancelled. Nothing was changed.');
  assert.equal(document.activeElement, act('activate'));
});

test('to resume is the same decision, so it shows the same values', async (t) => {
  const { wrote } = await open(t, [project('tidepool', { state: 'paused' })], { replies: { 'PUT /api/projects/tidepool': { project: project('tidepool'), reasons: [] } } });
  assert.match(words('.act-card'), /work here again\?.*edit files and run commands/);
  assert.equal(text(act('activate')), 'Resume with Touch ID');
  await press(act('activate'));
  assert.deepEqual(wrote()[0].body, { state: 'active' });
  assert.equal(words('#toast'), 'tidepool is active.');
});

// ------------------------------------------------------------ the list

test('the list: active, on hold or paused, not activated', async (t) => {
  await open(t, [
    project('new', { state: 'pending', ready: { count: null } }), project('busy', { busyStreak: 2 }), project('rest', { state: 'paused' }), project('held', { heldAt: at(8, 5) }),
    project('works'), project('idle', { ready: { count: 0 } }), project('broken', { state: 'error', lastError: 'x' }), project('fresh', { ready: { count: null } }),
  ], { hash: '#projects' });
  assert.equal(words('h1'), 'Projects');
  const shown = [...$('.ls').children].map((n) => (n.matches('.grp') ? `# ${text(n)}` : `${text(n.querySelector('b'))}: ${text(n.querySelector('small'))}`));
  assert.deepEqual(shown, [
    '# Active', 'busy: Could not be read just now', 'works: Works by itself', 'idle: No bead given to LaunchBox', 'broken: Stopped by an error', 'fresh: Not looked at yet',
    '# On hold or paused', 'rest: Paused', 'held: On hold since today 08:05', '# Not activated', 'new: Starts nothing until you activate it',
  ]);
  assert.match(words('.pane'), /Pick a project/);
  await press(act('project', 'works'));
  assert.equal(location.hash, '#projects/works');
  assert.equal(words('.pane h2'), 'works');
  assert.equal(act('project', 'works').getAttribute('aria-current'), 'true');
});

test('no project, a project that is gone, and a list that cannot be read', async (t) => {
  await t.test('none', async (t2) => { await open(t2, [], { hash: '#projects' }); assert.match(words('.pane'), /No project yet A project is a folder/); });
  await t.test('gone', async (t2) => { await open(t2, [project('a')], { beads: [] }); assert.match(words('.pane'), /This project is not here/); });
  await t.test('failed', async (t2) => {
    const { world } = await open(t2, [project('tidepool')], { replies: { 'GET /api/projects': fail(500, { error: 'disk full' }) } });
    assert.match(words('.pane'), /could not be read disk full/);
    delete world.replies['GET /api/projects'];
    await press($('.pane [data-act="reload"]'));
    assert.equal(words('.pane h2'), 'tidepool');
  });
});

test('a narrow page shows the list or the project, with a way back', async (t) => {
  const { go } = await open(t, [project('tidepool'), project('kite')], { hash: '#projects', narrow: true });
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, true]);
  await go('#projects/tidepool');
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [true, false]);
  assert.equal(act('back').getAttribute('href'), '#projects');
  assert.equal(document.activeElement, act('back'));
  await go('#projects');
  assert.equal(document.activeElement, act('project', 'tidepool'));
});

test('names from the server are text, never markup', async (t) => {
  const evil = '"><img src=x onerror=alert(1)>';
  const p = project('tidepool', { name: evil, path: evil, state: 'error', lastError: evil, warnings: [evil], config: { autoLabel: evil, gates: evil, cwd: evil, defaults: { permMode: evil } } });
  await open(t, [p], { beads: [b(evil, evil, { fit: 'you', why: evil })], jobs: [jobOf(`r${evil}`, 'running')] });
  await menu();
  await press(act('remove'));
  assert.equal($$('#page img').length, 0);
  assert.equal(words('.pane h2'), evil);
  assert.ok(text(problem('error')).includes(evil));
});

// ------------------------------------------------------------ the menu

test('the menu offers what the state allows, and Escape or a click outside closes it', async (t) => {
  const always = ['The phone may lift a hold', 'Look for new beads now', 'See how the beads depend on each other', 'Remove from LaunchBox…'];
  for (const [name, o, want] of [
    ['active', {}, ['Hold', 'Pause', ...always]], ['on hold', { heldAt: at(7) }, ['Pause', ...always]], ['error', { state: 'error' }, ['Hold', 'Pause', ...always]],
    ['paused', { state: 'paused' }, always], ['pending', { state: 'pending' }, always], ['phone', { phoneMayUnhold: true }, ['Hold', 'Pause', 'Only this Mac may lift a hold', ...always.slice(1)]],
  ]) {
    await t.test(name, async (t2) => {
      const { poll } = await open(t2, [project('tidepool', o)]);
      assert.deepEqual(await menu(), want);
      assert.equal(act('menu').getAttribute('aria-expanded'), 'true');
      assert.ok($('.menu').contains(document.activeElement));
      await poll();
      assert.ok($('.menu'), 'a poll leaves it open');
      document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      assert.equal($('.menu'), null);
      assert.equal(document.activeElement, act('menu'));
      await menu();
      document.body.click();
      assert.equal($('.menu'), null);
    });
  }
});

test('hold, pause, look and the phone each send their own request', async (t) => {
  const P = 'tidepool';
  const { wrote, world } = await open(t, [project(P)], { replies: {
    'POST /api/v2/projects/tidepool/hold': () => { world.projects = [project(P, { heldAt: at(9) })]; return { heldAt: at(9) }; },
    'PUT /api/projects/tidepool': () => { world.projects = [project(P, { state: 'paused' })]; return { project: world.projects[0] }; },
    'PUT /api/v2/projects/tidepool/phone-unhold': (body) => { world.projects = [project(P, { phoneMayUnhold: body.allowed })]; return { phoneMayUnhold: body.allowed }; },
    'POST /api/projects/tidepool/poll': { ok: true, ready: [{}, {}], started: [{}], reasons: [] },
  } });
  await menu();
  await press(act('look'));
  assert.equal(words('#toast'), 'Looked again. 1 bead starts now.');
  await menu();
  await press(act('phone'));
  assert.equal(words('#toast'), 'The phone may lift a hold now.');
  await menu();
  await press(act('phone'));
  await menu();
  await press(act('hold'));
  assert.match(words('#p-hold'), /On hold since today 09:00\. Nothing new starts here/);
  await menu();
  await press(act('pause'));
  assert.ok($('.act-card'));
  assert.deepEqual(wrote(), [
    { name: 'POST /api/projects/tidepool/poll', body: undefined }, { name: 'PUT /api/v2/projects/tidepool/phone-unhold', body: { allowed: true } },
    { name: 'PUT /api/v2/projects/tidepool/phone-unhold', body: { allowed: false } }, { name: 'POST /api/v2/projects/tidepool/hold', body: {} },
    { name: 'PUT /api/projects/tidepool', body: { state: 'paused' } },
  ]);
});

test('lift the hold: here with Touch ID, or without it when the phone may too', async (t) => {
  const wait = later();
  const { wrote, world, poll } = await open(t, [project('tidepool', { heldAt: at(7) })], { replies: { 'DELETE /api/v2/projects/tidepool/hold': wait.reply } });
  assert.match(words('#p-hold'), /It is lifted here, with Touch ID/);
  await press(act('lift'));
  assert.deepEqual(wrote(), [{ name: 'DELETE /api/v2/projects/tidepool/hold', body: { atMac: true } }]);
  assert.match(words('#p-hold'), /Waiting for Touch ID…/);
  world.projects = [project('tidepool')];
  wait.go({ ok: true, heldAt: null });
  await settle();
  assert.equal($('#p-hold'), null);
  world.projects = [project('tidepool', { heldAt: at(7), phoneMayUnhold: true })];
  await poll();
  assert.match(words('#p-hold'), /You can lift it here or on the phone/);
});

test('remove asks in the page, and a bead that runs is named before it is forced', async (t) => {
  const DEL = 'DELETE /api/projects/tidepool';
  const { wrote, world } = await open(t, [project('tidepool'), project('kite')], { replies: { [DEL]: fail(409, { error: 'leased', held: ['td-18'] }) } });
  await menu();
  await press(act('remove'));
  assert.match(words('#p-ask'), /Remove tidepool from LaunchBox\? Its files and beads stay/);
  assert.equal(document.activeElement, act('keep'));
  await press(act('keep'));
  assert.equal(words('#p-ask'), '');
  assert.deepEqual(wrote(), []);
  await menu();
  await press(act('remove'));
  await press(act('remove-sure'));
  assert.match(words('#p-ask'), /A run still works on td-18/);
  world.replies[DEL] = () => { world.projects = [project('kite')]; return { ok: true }; };
  await press(act('remove-sure'));
  assert.deepEqual(wrote(), [{ name: DEL, body: {} }, { name: DEL, body: { force: true } }]);
  assert.equal(location.hash, '#projects');
  assert.equal(act('project', 'tidepool'), null);
  assert.equal(words('#toast'), 'tidepool is removed.');
});

// ------------------------------------------------------------ the graph

test('the graph opens in the page with one ticket, in a frame that may only run its script', async (t) => {
  let n = 0;
  const READY = 'GET /api/v2/projects/tidepool/ready-all';
  const { go, poll, count } = await open(t, [project('tidepool')], { replies: { 'POST /api/v2/projects/tidepool/graph-ticket': () => ({ ticket: `t/${++n}` }) } });
  await menu();
  await press(act('graph'));
  assert.equal(location.hash, '#projects/tidepool?show=graph');
  const frame = $('#p-frame');
  assert.equal(frame.getAttribute('src'), '/api/v2/projects/tidepool/graph.html?ticket=t%2F1');
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  const asked = count(READY);
  await poll();
  assert.equal($('#p-frame'), frame, 'a ticket opens it once, so a poll must not draw it again');
  assert.equal(count(READY), asked);
  await press(act('graph-again'));
  assert.match($('#p-frame').getAttribute('src'), /ticket=t%2F2$/);
  assert.equal(act('back').getAttribute('href'), '#projects/tidepool');
  await go('#projects/tidepool');
  assert.ok(ids('LaunchBox will do these'));
  await go('#graph?id=tidepool');
  assert.match($('#p-frame').getAttribute('src'), /ticket=t%2F3$/, 'the address of v2 opens it too');
});

test('a graph that cannot be read says so', async (t) => {
  await open(t, [project('tidepool')], { hash: '#projects/tidepool?show=graph', replies: { 'POST /api/v2/projects/tidepool/graph-ticket': fail(500, { error: 'bd is away' }) } });
  assert.match(words('#p-graph'), /The graph could not be read bd is away/);
  assert.ok(act('graph-again'));
});

// ------------------------------------------------------------ the folded parts

test('merge triage and the config line are folded, and a poll leaves them as they are', async (t) => {
  const { wrote, world, poll } = await open(t, [project('tidepool')], { replies: { 'PUT /api/v2/projects/tidepool/triage': () => { world.triage = { mode: 'shadow', shadowResults: 3, shadowNeeded: 20 }; return world.triage; } } });
  assert.deepEqual([$('#p-triage').open, $('#p-config').open], [false, false]);
  assert.equal(words('#p-triage summary'), 'Second look before a merge off');
  assert.equal(words('#p-config summary'), 'How it runs here from .scheduler.json');
  assert.match(words('#p-config-in'), /Checks ?npm test/);
  $('#p-triage').open = true;
  await press(act('triage', 'off'));
  assert.deepEqual(wrote(), [], 'it is off already');
  await press(act('triage', 'shadow'));
  assert.deepEqual(wrote()[0].body, { mode: 'shadow' });
  assert.equal(act('triage', 'shadow').getAttribute('aria-pressed'), 'true');
  assert.match(words('#p-triage'), /Claude votes, you decide.*3 of 20 votes so far/);
  await poll();
  assert.equal($('#p-triage').open, true);
});

// What v2 could do and v3 could not (claude-scheduler-6ei.17, tests/v3-parity.test.js).
const RULES = { ...TRIAGE, alwaysReview: ['db', 'lib/auth'], maxFiles: null, maxLines: 120, model: null, defaults: { maxFiles: 15, maxLines: 300 } };
const PUT_RULES = 'PUT /api/v2/projects/tidepool/triage/settings';
const VOTES = 'GET /api/v2/projects/tidepool/triage/history?limit=20';
const rule = (key) => $(`[data-rule="${key}"]`);
const type = async (node, value) => { node.focus(); node.value = value; node.dispatchEvent(new window.Event('input', { bubbles: true })); await settle(); };

test('the rules of the second look: only what changed is sent, and the save says what each pattern matches', async (t) => {
  const answer = later();
  const { world, wrote, poll } = await open(t, [project('tidepool')], { replies: { [PUT_RULES]: answer.reply } });
  world.triage = { ...RULES };
  await poll();
  assert.equal(rule('alwaysReview').value, 'db\nlib/auth');
  assert.deepEqual([rule('maxFiles').value, rule('maxFiles').placeholder, rule('maxLines').value, rule('model').value], ['', '15', '120', '']);
  assert.equal(act('rules'), null, 'nothing to save yet');
  await type(rule('alwaysReview'), 'db\n\n  lib/atuh \n');
  await type(rule('maxFiles'), '9');
  await type(rule('maxLines'), '');
  await press(act('rules'));
  assert.deepEqual(wrote()[0].body, { alwaysReview: ['db', 'lib/atuh'], maxFiles: 9, maxLines: null });
  assert.match(words('#p-rules-foot'), /^Waiting for Touch ID…$/);
  assert.equal(rule('alwaysReview').disabled, true, 'what is typed now would be lost');
  world.triage = { ...RULES, alwaysReview: ['db', 'lib/atuh'], maxFiles: 9, maxLines: null };
  answer.go({ ...world.triage, alwaysReviewMatches: [{ pattern: 'db', count: 1 }, { pattern: 'lib/atuh', count: 0 }] });
  await settle();
  assert.equal(words('#toast'), 'The rules are saved.');
  assert.deepEqual($$('#p-matches li').map(text), ['db matches 1 file', 'lib/atuh matches no file']);
  assert.deepEqual([rule('alwaysReview').disabled, act('rules')], [false, null]);
  await poll();
  assert.equal($$('#p-matches li').length, 2, 'a poll leaves them');
  await type(rule('alwaysReview'), 'db');
  assert.equal(words('#p-matches'), '', 'they were counted for other patterns');
});

test('what is typed in the rules stays through a poll and a refusal, and never moves to another project', async (t) => {
  const { world, wrote, poll, go } = await open(t, [project('tidepool'), project('kite')], { replies: { [PUT_RULES]: fail(403, { code: 'approval_denied', error: 'no' }) } });
  world.triage = { ...RULES };
  await poll();
  await type(rule('maxFiles'), '201');
  await press(act('rules'));
  assert.deepEqual(wrote(), [], 'the server takes 1 to 200');
  assert.match(words('#p-rules-foot'), /^Files: type a whole number from 1 to 200, or leave it empty\./);
  assert.equal(document.activeElement, rule('maxFiles'));
  await type(rule('maxFiles'), '7');
  assert.doesNotMatch(words('#p-rules-foot'), /whole number/);
  world.triage = { ...RULES, shadowResults: 5, maxFiles: 3 };
  await poll();
  assert.equal(rule('maxFiles').value, '7');
  await press(act('rules'));
  assert.equal(words('#toast'), 'Touch ID was cancelled. Nothing was changed.');
  assert.equal(rule('maxFiles').value, '7');
  assert.ok(act('rules'), 'it can be sent again');
  await press(act('rules-undo'));
  assert.deepEqual([rule('maxFiles').value, act('rules')], ['3', null]);
  await type(rule('maxFiles'), '5');
  await press(act('rules-undo'));
  assert.equal(rule('maxFiles').value, '3', 'the same rules are drawn again');
  await go('#projects/kite');
  await go('#projects/tidepool'); // both are known now, so the next one is drawn at once
  await type(rule('maxFiles'), '8');
  await go('#projects/kite');
  assert.equal(words('.pane h2'), 'kite');
  assert.equal(rule('maxFiles').value, '3');
});

test('rules that are the same are not sent', async (t) => {
  const { world, wrote, poll } = await open(t, [project('tidepool')]);
  world.triage = { ...RULES, model: 'default' };
  await poll();
  await type(rule('alwaysReview'), ' db\nlib/auth\n');
  await press(act('rules'));
  assert.deepEqual(wrote(), []);
  assert.equal(words('#toast'), 'Nothing changed.');
  await type(rule('model'), 'haiku');
  world.replies[PUT_RULES] = { ...RULES, model: 'haiku', alwaysReviewMatches: null };
  await press(act('rules'));
  assert.deepEqual(wrote()[0].body, { model: 'haiku' });
  assert.equal(words('#p-matches'), '', 'the files could not be counted, and that is no zero');
});

test('the last votes are read when asked for, and say what you did and if it agreed', async (t) => {
  const row = (vote, ownerAction, o = {}) => ({ vote, ownerAction, branch: `scheduler/${vote}-${ownerAction}`, beadId: 'tidepool-9', title: 'Undo <b>works</b>', ...o });
  const { count, poll, world } = await open(t, [project('tidepool')], { replies: { [VOTES]: fail(500, { error: 'git is not there' }) } });
  await poll();
  assert.equal(count(VOTES), 0, 'a poll does not ask git about each branch');
  await press(act('votes'));
  assert.match(words('#p-votes'), /The votes could not be read\. git is not there ?Try again/);
  world.replies[VOTES] = { rows: [row('auto', 'merged'), row('quick', 'discarded'), row('full', 'waiting'), row(null, 'auto-merged', { beadId: null, title: null })] };
  await press(act('votes'));
  assert.deepEqual($$('[data-vote]').map((n) => text(n)), [
    '9Undo <b>works</b>Claude would merge it. You merged it.You agreed',
    '9Undo <b>works</b>Claude would ask for your OK. You discarded it.You did not agree',
    '9Undo <b>works</b>Claude would send it to you to review. It waits for you.',
    '–scheduler/null-auto-mergedNo vote. LaunchBox merged it.',
  ]);
  assert.equal(document.activeElement, act('votes'));
  world.replies[VOTES] = { rows: [] };
  await press(act('votes'));
  assert.match(words('#p-votes'), /^No vote yet\./);
});

test('Add and Plan a burst open their dialogs from the page', async (t) => {
  Object.assign(window.HTMLDialogElement.prototype, { showModal() { this.setAttribute('open', ''); }, close() { this.removeAttribute('open'); } });
  const dialog = () => $('dialog')?.getAttribute('aria-label') ?? null;
  const shut = async () => { $('dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })); await settle(); assert.equal(dialog(), null); };
  const { go, world } = await open(t, [project('tidepool'), project('kite'), project('held', { heldAt: at(7) })], { replies: { 'GET /api/v2/overview': { headroom: null }, 'GET /api/bursts': { active: null }, 'GET /api/pause': { mode: 'off' }, 'POST /api/bursts/plan': { ok: false, reason: 'x' } } });
  await press(act('add'));
  assert.equal(dialog(), 'Add a project');
  await shut();
  await press(act('burst'));
  assert.equal(dialog(), 'Plan a burst');
  assert.deepEqual($$('dialog [data-act="pick"]').filter((n) => n.checked).map((n) => n.dataset.v), ['tidepool'], 'this project, not all');
  await shut();
  await go('#projects/held');
  assert.equal(act('burst'), null, 'nothing starts in a project on hold');
  world.beads = [b('td-22', 'Sort species')];
  await go('#projects/tidepool');
  await settle();
  assert.equal(act('burst'), null, 'no bead is given');
  world.projects = [];
  await go('#projects');
  await settle();
  assert.equal(text($('.pane [data-act="add"]')), 'Add a project');
});

// ------------------------------------------------------------ what is wrong

const ENOENT = 'bd could not be run (ENOENT): bd';
const READY_ALL = 'GET /api/v2/projects/tidepool/ready-all';

test('each problem says what to do next', async (t) => {
  for (const [name, o, replies, key, want, button] of [
    ['config', { state: 'error', configErrors: ['.scheduler.json is not valid JSON: x'] }, {}, 'config', /not valid JSON: x Put the file right\. LaunchBox reads it again every minute/, 'look'],
    ['config, by the route', {}, { [READY_ALL]: fail(409, { code: 'no-config', error: 'autoLabel must be one label' }) }, 'config', /autoLabel must be one label Put the file right/, 'look'],
    ['switched off', { config: { enabled: false } }, {}, 'off', /Set "enabled" to true/, 'look'],
    ['folder gone', { state: 'error', lastError: ENOENT }, { [READY_ALL]: fail(502, { code: 'bd-failed', error: ENOENT }) }, 'folder', /\/code\/tidepool was moved or deleted.*Put the folder back, or remove the project/, 'look'],
    ['busy', {}, { [READY_ALL]: fail(503, { code: 'busy', error: 'x', busy: true }) }, 'busy', /Another program is using them.*close the other program/, 'reload'],
    ['no beads', { state: 'error', lastError: 'run `bd init` there' }, {}, 'error', /run `bd init` there Put that right\. LaunchBox looks again every minute/, 'look'],
    ['a warning', { warnings: ['Pause and re-activate it.'] }, {}, 'warning-0', /Pause and re-activate it/, null],
    ['no claude', { reasons: ['claude is not spawnable (ENOENT)'] }, {}, 'claude', /Put the path of Claude right in Settings/, null],
  ]) {
    await t.test(name, async (t2) => {
      await open(t2, [project('tidepool', o)], { replies });
      assert.deepEqual($$('[data-problem]').map((n) => n.dataset.problem), [key]);
      assert.match(text(problem(key)), want);
      assert.equal(problem(key).querySelector('button')?.dataset.act ?? null, button);
    });
  }
  await t.test('bd missing', async (t2) => {
    // Then every project fails the same way: one message, and not "the folder is gone".
    const { go } = await open(t2, [project('tidepool', { state: 'error', lastError: ENOENT })], {
      bd: { path: '/opt/bd', error: ENOENT }, replies: { [READY_ALL]: fail(502, { code: 'bd-failed', error: ENOENT }) },
    });
    assert.deepEqual($$('[data-problem]').map((n) => n.dataset.problem), ['bd']);
    assert.match(text(problem('bd')), /“\/opt\/bd”.*Install bd, or put its path right in Settings/);
    assert.equal(problem('bd').querySelector('a').getAttribute('href'), '#settings');
    await go('#projects');
    assert.ok(problem('bd'), 'also with no project open');
  });
});

test('a file that was put right is not called wrong in a project that is not read by itself', async (t) => {
  const { world, poll } = await open(t, [project('tidepool', { state: 'pending', configErrors: ['no autoLabel'] })]);
  assert.equal(problem('config'), null, 'the beads were read with the file as it is now');
  assert.equal($('.act-card .facts'), null, 'but what is stored says nothing about what is allowed');
  world.replies[READY_ALL] = fail(409, { code: 'no-config', error: 'no autoLabel' });
  await poll();
  assert.match(text(problem('config')), /It is read again when you activate/);
});

test('busy: the last beads stay, with their time', async (t) => {
  const { world, poll } = await open(t, [project('tidepool')]);
  world.replies[READY_ALL] = fail(503, { code: 'busy', error: 'x', busy: true });
  await poll();
  assert.match(text(problem('busy')), /You see what was there today \d\d:\d\d/);
  assert.deepEqual(ids('LaunchBox will do these'), ['td-19', 'td-20']);
});

test('LaunchBox does not answer: the last answer stays', async (t) => {
  const { world, poll } = await open(t, [project('tidepool')]);
  const before = $('.pane').innerHTML;
  world.down = true;
  await poll();
  assert.equal($('.pane').innerHTML, before);
  await press(act('take-back', 'td-19'));
  assert.match(words('#toast'), /did not answer, so it is not known if this was taken back/);
  assert.deepEqual(ids('LaunchBox will do these'), ['td-19', 'td-20']);
});

test('a poll with the same answer draws nothing again', async (t) => {
  const { poll } = await open(t, [project('tidepool')]);
  const [row, item] = [bead('td-19'), act('project', 'tidepool')];
  act('give', 'td-22').focus();
  await poll();
  assert.equal(bead('td-19'), row);
  assert.equal(act('project', 'tidepool'), item);
  assert.equal(document.activeElement, act('give', 'td-22'));
});

test('every control that writes is marked, and only those', async (t) => {
  await open(t, [project('tidepool', { heldAt: at(7) }), project('kite')]);
  await menu();
  const marked = (yes) => [...new Set($$('#page [data-act]').filter((n) => n.hasAttribute('data-mutating') === yes).map((n) => n.dataset.act))].sort();
  assert.deepEqual(marked(true), ['lift', 'look', 'pause', 'phone', 'remove', 'take-back', 'triage']);
  assert.deepEqual(marked(false), ['add', 'graph', 'menu', 'project', 'votes']);
});

test('only the button of the card can activate', () => {
  // The airlock of CLAUDE.md: a second place that sends it must be a decision, not a slip.
  const src = readFileSync(join(import.meta.dirname, '..', 'public', 'v3', 'pages', 'projects.js'), 'utf8');
  assert.equal(src.match(/setState\(p, 'active'\)/g).length, 1);
  assert.equal(src.match(/writer\(p\.id, 'activate'/g).length, 1);
});

test('what is shown follows the answer at once, not the next read', async (t) => {
  const slow = later();
  const { world } = await open(t, [project('tidepool', { state: 'pending' })], { replies: { 'PUT /api/projects/tidepool': { project: project('tidepool', { heldAt: at(7) }), reasons: ['on hold since x'] } } });
  world.replies['GET /api/projects'] = slow.reply;
  await press(act('activate'));
  assert.equal($('.act-card'), null);
  assert.equal(words('#toast'), 'tidepool is active, but nothing starts yet. It is still on hold.');
  slow.go({ projects: [project('tidepool')], bd: null });
  await settle();
});

test('the same thing is not sent twice while the first one waits', async (t) => {
  const wait = later();
  const { wrote } = await open(t, [project('tidepool')], { replies: { 'PUT /api/v2/projects/tidepool/phone-unhold': wait.reply } });
  await menu();
  await press(act('phone'));
  await menu();
  await press(act('phone'));
  assert.equal(wrote().length, 1);
  wait.go({ phoneMayUnhold: true });
  await settle();
});

test('Escape leaves the question to remove', async (t) => {
  const { wrote } = await open(t, [project('tidepool')]);
  await menu();
  await press(act('remove'));
  document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(words('#p-ask'), '');
  assert.equal(document.activeElement, act('menu'));
  assert.deepEqual(wrote(), []);
});

test('bd missing on a narrow page stands above the list', async (t) => {
  await open(t, [project('tidepool')], { hash: '#projects', narrow: true, bd: { path: 'bd', error: ENOENT } });
  assert.ok($('.ls [data-problem="bd"]'));
});

test('without the route to give: busy is said, and no bead can be given', async (t) => {
  await open(t, [project('tidepool')], { replies: { [READY_ALL]: NO_ROUTE, 'GET /api/projects/tidepool/ready': { beads: [], busy: true, reasons: ['held by bd'] } } });
  assert.deepEqual($$('[data-problem]').map((n) => n.dataset.problem), ['busy']);
  const { beadGroups } = await import('../public/v3/pages/projects-logic.js');
  const groups = beadGroups({ project: project('tidepool'), beads: BEADS, editable: false });
  assert.deepEqual([...new Set(groups.flatMap((g) => g.rows.map((r) => r.act)))], [null]);
});

test('what Look for new beads says', async () => {
  const { lookedText } = await import('../public/v3/pages/projects-logic.js');
  const ready = [{}, {}];
  for (const [r, want] of [
    [{ ok: true, skipped: true, ready: [], started: [] }, /starts nothing here now/], [{ ok: true, busy: true }, /could not be read just now/],
    [{ ok: false, reasons: ['bad file'] }, /^Still not right\. bad file\.$/], [{ ok: true, projectHeld: true, ready }, /2 given beads are ready\. The project is on hold/],
    [{ ok: true, held: true, ready }, /LaunchBox is paused/], [{ ok: true, ready: [], started: [], skipped: [] }, /^Looked again\. No given bead is ready\.$/],
    [{ ok: true, ready, started: [], reasons: [], skipped: [{ reason: 'you took it' }] }, /None started: you took it\.$/],
  ]) assert.match(lookedText(r), want);
});
