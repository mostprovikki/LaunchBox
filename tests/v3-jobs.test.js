// The Jobs page of /v3 (claude-scheduler-6ei.12): the list with its switch, the form, and
// what a poll or a refused save must leave alone. Jobs have the shape of GET /api/jobs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { extensions, tmpData } from './helpers.js';
import { manifest } from '../lib/extensions.js';
import { previewSchedule, validateJob } from '../lib/validate.js';

const PAGE = '<!doctype html><html data-theme="light"><body><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
window.confirm = () => { throw new Error('the page must not call confirm()'); };
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const PREVIEW_MS = 330; // the page waits a moment before it asks for the next starts
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));

// ------------------------------------------------------------ the data
const CWD = tmpData();
const EXTENSIONS = manifest(extensions);
const at = (days, h = 0, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.toISOString(); };
const job = (id, o = {}) => ({
  id, name: 'Photo backup', type: 'command', cwd: CWD, enabled: true, timeoutMin: 30, retryCount: 1, retryDelayMin: 5, notify: 'failure',
  schedule: { type: 'cron', expr: '0 9 * * *' }, params: { command: 'npm run backup' }, nextFire: at(1, 9), lastRun: null, ...o,
});
const claude = (id, o = {}) => job(id, { name: 'Docs tidy', type: 'claude', params: { prompt: 'Tidy the docs', model: 'opus', permMode: 'auto', extraArgs: '' }, ...o });
const bead = (id, o = {}) => claude(id, {
  name: 'tidepool: Undo works', enabled: false, nextFire: null, schedule: { type: 'once', at: at(-1) },
  params: { prompt: 'x', _beadId: 'td-4', _projectId: 'p1', _beadTitle: 'Undo works' }, ...o,
});
const last = (id, status = 'ok') => ({ id, status, startedAt: at(0), finishedAt: at(0), skipReason: null });
const fail = (status, body) => ({ status, body });

// ------------------------------------------------------------ the page
let copies = 0;
/** `replies`: "METHOD path" -> a body, a fail(), or a function of the sent body. */
async function open(t, jobs, { hash = '#jobs', runs = {}, tokens = {}, replies = {}, narrow = false } = {}) {
  const world = { jobs, runs, tokens, replies, down: false };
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
    const url = new URL(path, 'http://127.0.0.1');
    let out;
    if (name in world.replies) out = world.replies[name];
    else if (name === 'GET /api/jobs') out = { jobs: world.jobs };
    else if (name === 'GET /api/extensions') out = { extensions: EXTENSIONS };
    else if (name === 'GET /api/jobs/tokens?days=7') out = { byJob: world.tokens };
    else if (init.method === 'GET' && url.pathname === '/api/runs') {
      out = { runs: (world.runs[url.searchParams.get('job')] ?? []).slice(0, Number(url.searchParams.get('limit'))) };
    } else if (name === 'POST /api/schedule/preview') {
      // The server's own parser, so a sentence shown here is one the server says.
      try { out = previewSchedule(body.schedules, 3, { jobId: body.jobId }); } catch (e) { out = fail(400, { error: e.message }); }
    }
    assert.ok(out, `the page asked for ${name}`);
    if (typeof out === 'function') out = await out(body);
    const status = out.body ? out.status : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(out.body ?? out) };
  };
  $('#toast').innerHTML = '';
  $('#page').innerHTML = '';
  history.replaceState(null, '', `/v3${hash}`);
  // The real router, a new one for each test, so an address does what it does in the app.
  const n = ++copies;
  let onHash = null;
  const listen = window.addEventListener;
  window.addEventListener = (name, fn, ...more) => { if (name === 'hashchange') onHash = fn; listen.call(window, name, fn, ...more); };
  const router = await import(`../public/v3/router.js?jobs=${n}`);
  window.addEventListener = listen;
  const { default: page } = await import(`../public/v3/pages/jobs.js?jobs=${n}`);
  router.registerRoute('jobs', page);
  router.registerRoute('today', (_, host) => { host.innerHTML = '<h1>Today</h1>'; });
  router.registerRoute('runs', (_, host) => { host.innerHTML = '<h1>Runs</h1>'; });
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
    wrote: () => calls.filter((c) => !c.name.startsWith('GET ') && !c.name.includes('/preview')),
    asked: () => calls.filter((c) => c.name === 'POST /api/schedule/preview').map((c) => c.body),
    count: (name) => calls.filter((c) => c.name === name).length,
    poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); },
    go: async (to) => { location.hash = to; await settle(); },
  };
}

const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => p, go }; };
const press = async (node) => { assert.ok(node, 'the control is there'); node.focus(); node.click(); await settle(); };
const act = (name) => $(`[data-act="${name}"]`);
const item = (name) => $$('.item').find((n) => text(n.querySelector('b')) === name);
const items = () => $$('.item').map((n) => text(n.querySelector('b')));
const sw = (id) => $$('.sw[data-act="toggle"]').find((n) => n.dataset.v === id);
const control = (name) => $$('[data-m]').find((n) => n.dataset.m === name);
/** Types or picks a value the way a reader does. */
function fill(name, value) {
  const node = control(name);
  assert.ok(node, `the field ${name} is there`);
  if (node.type === 'checkbox') { if (node.checked !== value) node.click(); return node; }
  node.value = value;
  node.dispatchEvent(new window.Event('input', { bubbles: true }));
  node.dispatchEvent(new window.Event('change', { bubbles: true }));
  return control(name);
}
const save = () => press(act('save'));
const wrong = (field) => { const n = $$('[data-err]').find((x) => x.dataset.err === field); return n.hidden ? '' : text(n); };

// ------------------------------------------------------------ the body

/** What v2's dialog sends when the same things are typed into it. */
async function v2Body(input) {
  const { openJobDialog } = await import('../public/v2/pages/job-dialog.js');
  let sent = null;
  globalThis.fetch = async (path, init) => {
    let out = { next: [] };
    if (path === '/api/extensions') out = { extensions: EXTENSIONS };
    if (path === '/api/jobs') { sent = JSON.parse(init.body); out = { id: 'x' }; }
    return { ok: true, status: 200, text: async () => JSON.stringify(out) };
  };
  const { backdrop: root } = openJobDialog({});
  await settle();
  const set = (sel, value) => {
    const node = root.querySelector(sel);
    assert.ok(node, `v2 has ${sel}`);
    node.value = value;
    for (const type of ['input', 'change']) node.dispatchEvent(new window.Event(type, { bubbles: true }));
  };
  const click = (label) => [...root.querySelectorAll('button')].find((n) => text(n) === label).click();
  click(EXTENSIONS.find((e) => e.id === input.type).name);
  set('#jd-name', input.name);
  set('#jd-cwd', input.cwd);
  for (const [k, v] of Object.entries(input.params)) set(`#jd-params_${k}`, v);
  click('Cron');
  set('[aria-label="Schedule 1 cron expression"]', input.cron);
  click('Add another schedule');
  [...root.querySelectorAll('.schedrow')][1].querySelectorAll('.seg')[3].click();
  set('[aria-label="Schedule 2 offset minutes"]', input.offset);
  set('#jd-timeoutMin input', input.timeout);
  set('[aria-label="Extra headroom percent"]', input.headroom);
  set('#jd-notify', input.notify);
  root.querySelector('form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle(PREVIEW_MS); // its last previews go out before the next page listens
  assert.ok(sent, 'v2 sent a job');
  return sent;
}

test('a form made in v3 sends the same body as v2 for the same input', async (t) => {
  for (const input of [
    { type: 'claude', name: '  Morning tests ', cwd: CWD, params: { prompt: 'Run the tests', model: 'sonnet' }, cron: ' */5 9-17 * * 1-5 ', offset: '7', timeout: '45', headroom: '12', notify: 'always' },
    { type: 'command', name: 'Lint', cwd: CWD, params: { command: 'npm run lint' }, cron: '0 1 * * * 6', offset: '0', timeout: '5', headroom: '', notify: 'never' },
  ]) {
    await t.test(input.type, async (t2) => {
      const want = await v2Body(input);
      const { wrote } = await open(t2, [], { hash: '#jobs/new', replies: { 'POST /api/jobs': (body) => ({ ...job('n1'), ...body, id: 'n1' }) } });
      if (input.type === 'command') await press($('[data-act="type"][data-v="command"]'));
      fill('name', input.name);
      fill('cwd', input.cwd);
      for (const [k, v] of Object.entries(input.params)) fill(`params.${k}`, v);
      fill('rows.0.kind', 'cron');
      fill('rows.0.expr', input.cron);
      await press(act('add-row'));
      fill('rows.1.kind', 'afterReset');
      fill('rows.1.offsetMin', input.offset);
      fill('timeoutMin', input.timeout);
      fill('minHeadroomPct', input.headroom);
      fill('notify', input.notify);
      await save();
      assert.deepEqual(wrote(), [{ name: 'POST /api/jobs', body: want }]);
      assert.ok(validateJob(want, extensions).ok, 'and the server takes it');
    });
  }
});

test('a save without a change sends the job as it is, whatever its schedule', async (t) => {
  const schedule = [
    { type: 'cron', expr: '*/5 9-17 * * 1-5' }, { type: 'cron', expr: '7 * * * *' }, { type: 'cron', expr: '15 9 * * 3' },
    { type: 'afterReset', window: 'seven_day', offsetMin: 9, jitterMin: 4 }, { type: 'once', at: at(2, 7) },
  ];
  const full = claude('j1', { schedule, notify: 'never', params: { prompt: '\n two\nlines </textarea>', model: 'haiku', permMode: 'default', extraArgs: '--max-turns 3', budget: { ignoreGuard: true, minHeadroomPct: 20 } } });
  const { wrote } = await open(t, [full], { hash: '#jobs/j1', replies: { 'PUT /api/jobs/j1': full } });
  assert.deepEqual($$('[data-m$=".kind"]').map((n) => n.value), ['cron', 'hourly', 'weekly', 'afterReset', 'once']);
  assert.equal(control('params.prompt').value, full.params.prompt);
  await save();
  const { id, nextFire, lastRun, ...want } = full;
  assert.deepEqual(wrote(), [{ name: 'PUT /api/jobs/j1', body: want }]);
});

test('each control writes its own field', async (t) => {
  const { wrote } = await open(t, [claude('j1')], { hash: '#jobs/j1', replies: { 'PUT /api/jobs/j1': claude('j1') } });
  fill('rows.0.kind', 'weekly');
  fill('rows.0.weekday', '5');
  fill('rows.0.time', '18:20');
  await press(act('add-row'));
  fill('rows.1.kind', 'hourly');
  fill('rows.1.minute', '40');
  await press(act('add-row'));
  fill('rows.2.kind', 'afterReset');
  fill('rows.2.window', 'seven_day');
  fill('rows.2.jitterMin', '0');
  fill('params.permMode', 'acceptEdits');
  fill('params.extraArgs', '--max-turns 9');
  fill('retryCount', '3');
  fill('retryDelayMin', '20');
  fill('guard', false);
  fill('enabled', false);
  await save();
  const { body } = wrote()[0];
  assert.deepEqual(body.schedule, [
    { type: 'cron', expr: '20 18 * * 5' }, { type: 'cron', expr: '40 * * * *' }, { type: 'afterReset', window: 'seven_day', offsetMin: 3, jitterMin: 0 },
  ]);
  assert.deepEqual(body.params, { prompt: 'Tidy the docs', model: 'opus', permMode: 'acceptEdits', extraArgs: '--max-turns 9', budget: { ignoreGuard: true } });
  assert.deepEqual([body.retryCount, body.retryDelayMin, body.enabled], [3, 20, false]);
});

// ------------------------------------------------------------ the list

test('the list: the next start, a switch and the last seven results', async (t) => {
  const run = (id, status) => ({ id, jobId: 'j1', status });
  const { count, poll, world } = await open(t, [
    job('j1', { lastRun: last('r9', 'running') }), claude('j2', { enabled: false, nextFire: null }), claude('j3', { name: 'After it', nextFire: null, schedule: { type: 'afterReset', window: 'five_hour', offsetMin: 3, jitterMin: 2 } }),
    job('j4', { name: 'Links', nextFire: at(1, 7, 5) }),
  ], { runs: { j1: [run('r9', 'running'), run('r8', 'ok'), run('r7', 'fail'), run('r6', 'timeout'), run('r5', 'skipped'), run('r4', 'ok'), run('r3', 'ok'), run('r2', 'ok'), run('r1', 'fail')] } });
  assert.equal(words('h1'), 'Jobs');
  assert.equal(text(item('Photo backup').querySelector('small')), 'Runs now');
  assert.equal(text(item('Docs tidy').querySelector('small')), 'Off');
  assert.equal(text(item('Links').querySelector('small')), 'Next tomorrow 07:05');
  assert.match(text(item('After it').querySelector('small')), /after 5-hour reset/);
  assert.deepEqual([sw('j1').checked, sw('j2').checked], [true, false]);
  assert.equal(sw('j1').getAttribute('aria-label'), 'Photo backup on');
  // The oldest is at the left, and the one that still runs has no result yet.
  const hist = item('Photo backup').querySelector('.hist');
  assert.deepEqual([...hist.children].map((n) => n.className), ['', '', '', 's', 'f', 'f', '']);
  assert.equal(hist.getAttribute('aria-label'), 'The last 7 runs: 2 failed');
  assert.equal(item('Links').querySelector('.hist'), null);

  await poll();
  assert.equal(count('GET /api/runs?job=j1&limit=12'), 1, 'the same last run is not asked about again');
  world.jobs = [job('j1', { lastRun: last('r9', 'ok') }), ...world.jobs.slice(1)];
  world.runs.j1[0].status = 'ok';
  await poll();
  assert.deepEqual([...item('Photo backup').querySelectorAll('.hist i')].map((n) => n.className), ['', '', 's', 'f', 'f', '', '']);
});

test('no job yet: it says what a job is and offers one', async (t) => {
  await open(t, []);
  assert.match(words('.pane .none'), /No job yet A job runs Claude or a command on a schedule/);
  assert.ok($('.pane .none a[href="#jobs/new"]'));
});

test('search finds a job by its command, and says when none matches', async (t) => {
  await open(t, [job('j1'), claude('j2')]);
  const box = $('input[type=search]');
  const find = (q) => { box.value = q; box.dispatchEvent(new window.Event('input', { bubbles: true })); };
  find('RUN BACKUP');
  assert.deepEqual(items(), ['Photo backup']);
  find('nothing like it');
  assert.match(words('.ls'), /No job matches/);
});

test('a job of a bead stands apart: no switch, no form, and it can be deleted', async (t) => {
  // An edit through PUT drops the bead's id from the job, so there is none here.
  const triage = claude('t1', { name: 'triage: tidepool td-4', enabled: false, params: { prompt: 'x', _kind: 'triage' } });
  const { count } = await open(t, [bead('b1', { lastRun: last('r1') }), job('j1'), triage]);
  assert.deepEqual(items(), ['Photo backup']);
  assert.equal(words('[data-act="made"]'), 'Made by LaunchBox, 2');
  await press(act('made'));
  assert.deepEqual(items(), ['Photo backup', 'Undo works', 'triage: tidepool td-4']);
  assert.equal($$('.sw').length, 1);
  assert.equal(count('GET /api/runs?job=b1&limit=12'), 0, 'hundreds of them are not asked about');
  await press(item('Undo works'));
  assert.match(words('.pane'), /td-4/);
  assert.equal(act('save'), null);
  assert.equal(act('copy'), null);
  assert.ok(act('delete'));
  assert.equal(count('GET /api/runs?job=b1&limit=12'), 1);
});

test('names from the server are text, never markup', async (t) => {
  const evil = '"><img src=x onerror=alert(1)>';
  await open(t, [claude('j1', { name: evil, cwd: evil, params: { prompt: `</textarea>${evil}`, extraArgs: evil }, schedule: { type: 'cron', expr: evil } })], { hash: '#jobs/j1' });
  await settle(PREVIEW_MS);
  assert.equal($$('#page img').length, 0);
  assert.deepEqual([words('.pane h2'), control('name').value, control('cwd').value, control('params.extraArgs').value, control('rows.0.expr').value], [evil, evil, evil, evil, evil]);
});

// ------------------------------------------------------------ the switch

test('the switch: it waits for Touch ID, and a refusal puts it back', async (t) => {
  const wait = later();
  const { wrote, world } = await open(t, [job('j1', { enabled: false, nextFire: null })], { replies: { 'PUT /api/jobs/j1': wait.reply } });
  await press(sw('j1'));
  assert.deepEqual(wrote(), [{ name: 'PUT /api/jobs/j1', body: { enabled: true } }]);
  assert.equal(sw('j1').disabled, true);
  assert.match(text(item('Photo backup')), /Waiting for Touch ID…/);
  wait.go(fail(403, { code: 'approval_denied', error: 'no' }));
  await settle();
  assert.deepEqual([sw('j1').checked, sw('j1').disabled], [false, false]);
  assert.equal(document.activeElement, sw('j1'));
  assert.equal(words('#toast'), 'Touch ID was cancelled. Nothing was changed.');

  world.replies['PUT /api/jobs/j1'] = () => { world.jobs = [job('j1')]; return world.jobs[0]; };
  await press(sw('j1'));
  assert.equal(sw('j1').checked, true);
  assert.match(text(item('Photo backup')), /Next tomorrow 09:00/);
});

test('switching the open job keeps what is typed, and the save sends the new switch', async (t) => {
  const { wrote, world, go } = await open(t, [job('j1')], { hash: '#jobs/j1' });
  world.replies['PUT /api/jobs/j1'] = (body) => { world.jobs = [{ ...world.jobs[0], ...body }]; return world.jobs[0]; };
  fill('name', 'New name');
  await press(sw('j1'));
  assert.deepEqual([control('name').value, control('enabled').checked], ['New name', false]);
  await save();
  assert.deepEqual([wrote().at(-1).body.name, wrote().at(-1).body.enabled], ['New name', false]);
  await press(sw('j1'));
  await go('#today');
  assert.equal(words('#page'), 'Today', 'the switch is saved already, so it is no change of the form');
});

// ------------------------------------------------------------ next starts

test('the next starts come from the server, in one request for a burst of keys', async (t) => {
  const { asked } = await open(t, [job('j1')], { hash: '#jobs/j1' });
  await settle(PREVIEW_MS);
  assert.deepEqual(asked(), [{ schedules: [{ type: 'cron', expr: '0 9 * * *' }], jobId: 'j1' }]);
  assert.match(words('#jf-next-0'), /^Next: \S+ 09:00, then \S+ 09:00, then \S+ 09:00$/);
  fill('rows.0.kind', 'cron');
  for (const expr of ['0', '0 9', '0 99 * * *']) fill('rows.0.expr', expr);
  await settle(PREVIEW_MS);
  assert.equal(asked().length, 2);
  // The sentence is the parser's own: only it knows what is wrong.
  assert.throws(() => previewSchedule([{ type: 'cron', expr: '0 99 * * *' }]), (e) => e.message.replace(/\s+/g, ' ').trim() === words('#jf-next-0'));
  assert.equal(control('rows.0.expr').getAttribute('aria-invalid'), 'true');
  fill('rows.0.kind', 'once');
  assert.equal(words('#jf-next-0'), 'Pick a day and a time.');
  fill('rows.0.at', '2020-01-01T10:00');
  await settle(PREVIEW_MS);
  assert.equal(words('#jf-next-0'), 'This time is in the past, so it will not start.');
  fill('rows.0.kind', 'afterReset');
  await settle(PREVIEW_MS);
  assert.equal(words('#jf-next-0'), 'The reset time is not known yet, so neither is this one.');
});

test('a late answer about an old schedule is not shown', async (t) => {
  const first = later();
  const { world } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/schedule/preview': first.reply } });
  await settle(PREVIEW_MS);
  delete world.replies['POST /api/schedule/preview'];
  fill('rows.0.time', '18:00');
  await settle(PREVIEW_MS);
  assert.match(words('#jf-next-0'), /18:00/);
  first.go({ next: [at(1, 9)], unknown: false });
  await settle();
  assert.match(words('#jf-next-0'), /18:00/);
});

test('a late answer about the job before is not shown on the next one', async (t) => {
  const first = later();
  const { world, go } = await open(t, [job('j1'), claude('j2')], { hash: '#jobs/j1', replies: { 'POST /api/schedule/preview': first.reply } });
  await settle(PREVIEW_MS);
  delete world.replies['POST /api/schedule/preview'];
  await go('#jobs/j2');
  await settle(PREVIEW_MS);
  assert.match(words('#jf-next-0'), /09:00/);
  first.go({ next: [at(1, 4)], unknown: false });
  await settle();
  assert.match(words('#jf-next-0'), /09:00/);
});

// ------------------------------------------------------------ a wrong save

test('a wrong save marks each field with its text, says how many, and keeps what is typed', async (t) => {
  const { wrote } = await open(t, [], { hash: '#jobs/new' });
  assert.equal($('details.fold').open, false);
  fill('name', '   ');
  fill('params.prompt', 'Keep this');
  fill('timeoutMin', '5000');
  fill('minHeadroomPct', '100');
  await press(act('add-row'));
  fill('rows.1.kind', 'once');
  await save();
  assert.deepEqual(wrote(), []);
  assert.equal(words('#j-top'), 'Not saved. 5 fields need a change.');
  assert.equal(wrong('name'), 'A job needs a name.');
  assert.match(wrong('cwd'), /working directory is required/);
  assert.match(wrong('schedule.1'), /no date and time/);
  assert.equal(wrong('schedule.0'), '');
  assert.equal(wrong('timeoutMin'), 'Timeout must be 1–1440.');
  assert.match(wrong('minHeadroomPct'), /1–99%/);
  assert.equal(wrong('params.prompt'), '');
  assert.equal($('details.fold').open, true, 'a wrong field is never folded away');
  assert.deepEqual($$('[aria-invalid="true"]').map((n) => n.dataset.m), ['name', 'rows.1.at', 'cwd', 'timeoutMin', 'minHeadroomPct']);
  assert.equal(document.activeElement, control('name'));
  assert.deepEqual([control('params.prompt').value, control('timeoutMin').value], ['Keep this', '5000']);

  const name = fill('name', 'Tests');
  assert.equal(control('name'), name, 'typing does not draw the form again');
  assert.equal(wrong('name'), '');
  assert.equal(words('#j-top'), 'Not saved. 4 fields need a change.');
});

test('what runs is asked for by its own name', async (t) => {
  const { wrote } = await open(t, [], { hash: '#jobs/new' });
  fill('name', 'Tests');
  fill('cwd', CWD);
  await save();
  assert.deepEqual(wrote(), []);
  assert.match(wrong('params.prompt'), /^Goal prompt is required/);
  assert.equal(words('#j-top'), 'Not saved. 1 field needs a change.');
  assert.equal(document.activeElement, control('params.prompt'));
});

test('what the server refuses is shown in its own words, and nothing typed is lost', async (t) => {
  const { world } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'PUT /api/jobs/j1': fail(400, { errors: ['cwd must be an existing directory', 'schedule <b>never</b> fires'] }) } });
  fill('cwd', '/no/such');
  await save();
  assert.match(words('#j-top'), /^Not saved\. LaunchBox says: cwd must be an existing directory schedule <b>never<\/b> fires$/);
  assert.equal(control('cwd').value, '/no/such');
  assert.equal($('#j-set').disabled, false);
  assert.equal(document.activeElement, act('save'));

  world.replies['PUT /api/jobs/j1'] = fail(409, { code: 'approval_timeout', error: 'x' });
  await save();
  assert.equal(words('#j-top'), 'Touch ID got no answer. Nothing was saved.');
  world.down = true;
  await save();
  assert.match(words('#j-top'), /not known if this was saved/);
  assert.equal(control('cwd').value, '/no/such');
});

test('while a save waits, the form is fixed and a second save is not sent', async (t) => {
  const wait = later();
  const { wrote, poll } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'PUT /api/jobs/j1': wait.reply } });
  fill('name', 'New name');
  await save();
  assert.equal($('#j-set').disabled, true);
  assert.equal(words('#j-acts .wait'), 'Waiting for Touch ID…');
  $('#j-form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await poll();
  assert.equal(wrote().length, 1);
  wait.go({ ...job('j1'), name: 'New name' });
  await settle();
  assert.equal($('#j-set').disabled, false);
});

test('a new job opens after the save, and its next start is said', async (t) => {
  const { world } = await open(t, [], { hash: '#jobs/new' });
  world.replies['POST /api/jobs'] = (body) => { world.jobs = [{ ...job('n1'), ...body }]; return world.jobs[0]; };
  fill('name', 'Morning tests');
  fill('params.prompt', 'Run them');
  fill('cwd', CWD);
  await save();
  assert.equal(location.hash, '#jobs/n1');
  assert.equal(words('.pane h2'), 'Morning tests');
  assert.equal(words('#toast'), 'Saved. Next run tomorrow 09:00.');
  assert.equal(item('Morning tests').getAttribute('aria-current'), 'true');
});

// ------------------------------------------------------------ the form

test('the fields are those of the job type, and the type is fixed after it is made', async (t) => {
  const { go } = await open(t, [claude('j1')], { hash: '#jobs/new' });
  const params = () => $$('[data-m^="params."]').map((n) => n.dataset.m.slice(7));
  assert.deepEqual(params(), ['prompt', 'model', 'permMode', 'extraArgs']);
  assert.match(words('.pane'), /cannot run commands/);
  fill('name', 'Typed');
  await press($('[data-act="type"][data-v="command"]'));
  assert.deepEqual(params(), ['command']);
  assert.equal(control('name').value, 'Typed');
  assert.equal(document.activeElement, $('[data-act="type"][data-v="command"]'));
  await go('#jobs/j1');
  await press(act('leave'));
  assert.deepEqual(params(), ['prompt', 'model', 'permMode', 'extraArgs']);
  assert.equal(act('type'), null);
  assert.match(words('.pane'), /The kind cannot change after the job is made/);
});

test('limits and messages are folded, with their values in the line', async (t) => {
  await open(t, [claude('j1', { params: { prompt: 'x', budget: { minHeadroomPct: 20 } } })], { hash: '#jobs/j1' });
  assert.equal($('details.fold').open, false);
  assert.equal(words('summary'), 'Limits and messages stops after 30 min, 1 retry, tells you when it fails, needs 20% free');
  fill('timeoutMin', '90');
  fill('retryCount', '2');
  fill('notify', 'never');
  fill('guard', false);
  fill('enabled', false);
  assert.equal(words('summary'), 'Limits and messages stops after 90 min, 2 retries, never tells you, needs 20% free, ignores the budget, switched off');
});

test('a schedule can be added and removed, but never the last one', async (t) => {
  await open(t, [job('j1')], { hash: '#jobs/j1' });
  assert.equal(act('rm-row'), null);
  await press(act('add-row'));
  fill('rows.1.time', '18:00');
  assert.equal($$('[data-act="rm-row"]').length, 2);
  await press(act('rm-row'));
  assert.equal(control('rows.0.time').value, '18:00');
  assert.equal(act('rm-row'), null);
});

test('a poll keeps the form: the text, the cursor and the fold', async (t) => {
  const { world, poll } = await open(t, [job('j1')], { hash: '#jobs/j1' });
  const name = fill('name', 'Half a na');
  $('details.fold').open = true;
  name.focus();
  name.setSelectionRange(2, 4);
  world.jobs = [job('j1', { lastRun: last('r1', 'fail'), timeoutMin: 77 }), claude('j2')];
  world.runs.j1 = [{ id: 'r1', status: 'fail' }];
  await poll();
  assert.equal(items().length, 2);
  assert.equal(control('name'), name);
  assert.deepEqual([name.value, document.activeElement, name.selectionStart, name.selectionEnd], ['Half a na', name, 2, 4]);
  assert.equal($('details.fold').open, true);
  assert.equal($('.pane .hist').getAttribute('aria-label'), 'The last 1 run: 1 failed');
});

test('a job changed elsewhere is shown, as long as nothing is typed here', async (t) => {
  const { world, poll } = await open(t, [job('j1')], { hash: '#jobs/j1' });
  world.jobs = [job('j1', { name: 'Renamed', timeoutMin: 77 })];
  await poll();
  assert.deepEqual([control('name').value, control('timeoutMin').value], ['Renamed', '77']);
});

// ------------------------------------------------------------ leaving

test('leaving a changed form asks in the page', async (t) => {
  const { go } = await open(t, [job('j1'), claude('j2')], { hash: '#jobs/j1' });
  fill('name', 'Changed');
  await go('#today');
  assert.equal(location.hash, '#jobs/j1', 'the address stays with the form');
  assert.match(words('[role="alertdialog"]'), /Leave without saving\?/);
  assert.equal(document.activeElement, act('stay'));
  await press(act('stay'));
  assert.equal($('[role="alertdialog"]'), null);
  assert.equal(control('name').value, 'Changed');

  await press(item('Docs tidy'));
  assert.equal(location.hash, '#jobs/j1');
  await press(act('leave'));
  assert.equal(location.hash, '#jobs/j2');
  assert.equal(control('name').value, 'Docs tidy');
  await go('#jobs/j1');
  assert.equal(control('name').value, 'Photo backup', 'what was left is gone');
  await go('#today');
  assert.equal(words('#page'), 'Today', 'a form without a change does not ask');
});

test('a change that was taken back does not ask, and Escape stays', async (t) => {
  const schedule = [{ type: 'afterReset', window: 'five_hour', offsetMin: 3, jitterMin: 2 }, { type: 'cron', expr: '0 9 * * 3' }];
  const { go } = await open(t, [job('j1', { schedule })], { hash: '#jobs/j1' });
  fill('name', 'Changed');
  await go('#jobs');
  act('stay').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal($('[role="alertdialog"]'), null);
  fill('name', 'Photo backup');
  for (const [name, other, own] of [['timeoutMin', '9', '30'], ['rows.0.offsetMin', '9', '3'], ['rows.1.weekday', '5', '3']]) { fill(name, other); fill(name, own); }
  await go('#jobs');
  assert.equal(location.hash, '#jobs');
  assert.match(words('.pane'), /Pick a job to change it/);
});

test('closing the window with a changed form warns', async (t) => {
  await open(t, [job('j1')], { hash: '#jobs/j1' });
  const close = () => { const ev = new window.Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; };
  assert.equal(close(), false);
  fill('name', 'Changed');
  assert.equal(close(), true);
});

// ------------------------------------------------------------ run now, copy, delete

test('Run now starts the job and opens its run', async (t) => {
  const { wrote } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/jobs/j1/run': { id: 'r 7', status: 'running' } } });
  await press(act('run'));
  assert.deepEqual(wrote(), [{ name: 'POST /api/jobs/j1/run', body: {} }]);
  assert.equal(location.hash, '#runs/r%207');
});

test('Run now with a changed form stays on the form', async (t) => {
  await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/jobs/j1/run': { id: 'r7', status: 'running' } } });
  fill('name', 'Changed');
  await press(act('run'));
  assert.equal(location.hash, '#jobs/j1');
  assert.equal($('[role="alertdialog"]'), null);
  assert.equal(words('#toast'), 'Photo backup runs now.');
});

test('Run now in a pause asks in the page before it runs anyway', async (t) => {
  const { wrote } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: {
    'POST /api/jobs/j1/run': (body) => (body.force ? { id: 'r8', status: 'queued' } : { id: 'r7', status: 'skipped', meta: { skipReason: 'paused (soft)' } }),
  } });
  await press(act('run'));
  assert.match(words('#j-head'), /LaunchBox is paused, so it did not start/);
  await press(act('force'));
  assert.deepEqual(wrote().map((c) => c.body), [{}, { force: true }]);
  assert.equal(location.hash, '#runs/r8');
});

test('Run now that did not start says why, and a job that runs links to its run', async (t) => {
  const { world, poll } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/jobs/j1/run': { id: 'r7', status: 'skipped', meta: { skipReason: 'headroom 9%' } } } });
  await press(act('run'));
  assert.equal(words('#toast'), 'It did not start: headroom 9%');
  assert.equal(act('force'), null);
  world.jobs = [job('j1', { lastRun: last('r9', 'running') })];
  await poll();
  assert.equal(act('run'), null);
  assert.ok($('.ph a[href="#runs/r9"]'));
});

test('Copy opens a new form with the values of the job', async (t) => {
  const { wrote } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/jobs': job('n1') } });
  await press(act('copy'));
  assert.equal(location.hash, '#jobs/new?copy=j1');
  assert.equal(control('name').value, 'Photo backup (copy)');
  assert.equal(words('.pane h2'), 'New job');
  await save();
  assert.deepEqual([wrote()[0].name, wrote()[0].body.params, wrote()[0].body.timeoutMin], ['POST /api/jobs', { command: 'npm run backup' }, 30]);
});

test('Delete takes two taps and Touch ID, and says that the runs go too', async (t) => {
  const { wrote, world } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'DELETE /api/jobs/j1': fail(403, { code: 'approval_denied', error: 'x' }) } });
  await press(act('delete'));
  assert.deepEqual(wrote(), []);
  assert.equal(text(act('delete')), 'Delete it for good');
  assert.match(words('#j-acts'), /Its past runs and their logs are deleted too/);
  assert.equal(document.activeElement, act('delete'));
  await press(act('delete'));
  assert.equal(wrote().length, 1);
  assert.equal(words('#toast'), 'Touch ID was cancelled. Nothing was deleted.');
  assert.equal(text(act('delete')), 'Delete job', 'it has to be asked for again');

  world.replies['DELETE /api/jobs/j1'] = () => { world.jobs = []; return { ok: true }; };
  fill('name', 'Changed');
  await press(act('delete'));
  await press(act('delete'));
  assert.equal(location.hash, '#jobs', 'the typed changes of a deleted job are not asked about');
  assert.equal(words('#toast'), 'Job deleted.');
  assert.match(words('.pane'), /No job yet/);
});

test('the tokens of the last 7 days are on the job, and a failure of theirs costs nothing else', async (t) => {
  const { world, poll } = await open(t, [job('j1')], { hash: '#jobs/j1', tokens: { j1: { tokens: 1_240_000 } } });
  assert.match(words('.ph'), /1\.2M tokens in 7 days/);
  world.replies['GET /api/jobs/tokens?days=7'] = fail(500, { error: 'no' });
  world.jobs = [job('j1'), claude('j2')];
  await poll();
  assert.equal(items().length, 2);
});

test('Plan this week opens from the list, and is not in the way of a search', async (t) => {
  Object.assign(window.HTMLDialogElement.prototype, { showModal() { this.setAttribute('open', ''); }, close() { this.removeAttribute('open'); } });
  await open(t, [job('j1')], { replies: { 'GET /api/v2/overview': { headroom: null }, 'GET /api/v2/plan-candidates?window=seven_day': { jobs: [] } } });
  await press(act('week'));
  assert.equal($('dialog').getAttribute('aria-label'), 'Plan this week');
  $('dialog').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal($('dialog'), null);
  const box = $('input[type=search]');
  box.value = items()[0];
  box.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(items().length, 1, 'the search finds it');
  assert.equal(act('week'), null);
});

test('each control that writes is marked, so it is off while LaunchBox does not answer', async (t) => {
  await open(t, [job('j1')], { hash: '#jobs/j1' });
  for (const name of ['save', 'run', 'delete', 'toggle']) assert.ok(act(name).hasAttribute('data-mutating'), name);
});

test('an address of a job that is gone, and a list that cannot be read', async (t) => {
  const { world, poll } = await open(t, [job('j1')], { hash: '#jobs/gone' });
  assert.match(words('.pane'), /This job is not here/);
  world.replies['GET /api/jobs'] = fail(500, { error: 'database is locked' });
  await poll();
  assert.equal(words('#toast'), 'database is locked');
  assert.deepEqual(items(), ['Photo backup'], 'the last answer stays');
});

test('a first read that fails says why and can be tried again', async (t) => {
  const { world } = await open(t, [job('j1')], { replies: { 'GET /api/jobs': fail(500, { error: 'database is locked' }) } });
  assert.match(words('.ls'), /The jobs could not be read ?database is locked/);
  delete world.replies['GET /api/jobs'];
  await press(act('reload'));
  assert.deepEqual(items(), ['Photo backup']);
});

test('a small window shows the list or the job, never both', async (t) => {
  const { go } = await open(t, [job('j1')], { narrow: true });
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, true]);
  await press(item('Photo backup'));
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [true, false]);
  await go($('.pane [data-act="back"]').getAttribute('href'));
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, true]);
});

test('Jobs and Runs do not take each other’s list for their own', async (t) => {
  const { go } = await open(t, [job('j1')]);
  await go('#runs');
  assert.equal(words('#page'), 'Runs');
  $('#page').innerHTML = '<div class="split"><div class="list"><input type="search"></div></div>'; // the frame of Runs
  await go('#jobs');
  assert.deepEqual(items(), ['Photo backup']);
  let left = null;
  const { registerRoute } = await import(`../public/v3/router.js?jobs=${copies}`);
  registerRoute('runs', (_, host) => { left = host.innerHTML; host.innerHTML = '<h1>Runs</h1>'; });
  await go('#runs');
  assert.equal(left, '');
});

test('the form of the job before does not listen on', async (t) => {
  const { go, wrote, asked } = await open(t, [job('j1'), claude('j2')], { hash: '#jobs/j1', replies: { 'PUT /api/jobs/j2': claude('j2') } });
  await go('#jobs/j2');
  const before = asked().length; // on a slow machine j1 was asked for while it was still open
  fill('rows.0.time', '18:00');
  await settle(PREVIEW_MS);
  assert.deepEqual([...new Set(asked().slice(before).map((b) => b.jobId))], ['j2']);
  await press(act('add-row'));
  assert.equal($$('.sched .r').length, 2);
  assert.equal(control('name').value, 'Docs tidy');
  fill('name', 'Tidy');
  await save();
  assert.deepEqual([wrote()[0].name, wrote()[0].body.name, wrote()[0].body.schedule.length], ['PUT /api/jobs/j2', 'Tidy', 2]);
});

test('next starts that have passed, or could not be read, are asked for again', async (t) => {
  const { world, asked, poll } = await open(t, [job('j1')], { hash: '#jobs/j1', replies: { 'POST /api/schedule/preview': fail(500, { error: 'no' }) } });
  await settle(PREVIEW_MS);
  assert.equal(words('#jf-next-0'), 'The next starts could not be read.');
  world.replies['POST /api/schedule/preview'] = { next: [new Date(Date.now() - 1000).toISOString()], unknown: false };
  await poll();
  await settle(PREVIEW_MS);
  delete world.replies['POST /api/schedule/preview'];
  await poll();
  await settle(PREVIEW_MS);
  assert.equal(asked().length, 3);
  assert.match(words('#jf-next-0'), /09:00/);
  await poll();
  await settle(PREVIEW_MS);
  assert.equal(asked().length, 3, 'one that is still ahead is not');
});
