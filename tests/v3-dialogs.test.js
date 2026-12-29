// The dialogs and the search box of /v3 (claude-scheduler-6ei.16): plan a burst, plan the
// week, add a project, search or do. The page is the real index.html and main.js in jsdom;
// answers have the shape of the routes in server.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

const HTML = readFileSync(join(import.meta.dirname, '..', 'public', 'v3', 'index.html'), 'utf8');
const dom = new JSDOM(HTML, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
// jsdom has the element but not its two methods.
let modals = 0;
Object.assign(window.HTMLDialogElement.prototype, {
  showModal() { modals++; this.setAttribute('open', ''); },
  close() { this.removeAttribute('open'); },
});

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));
const settle = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const PLAN_WAIT = 340; // the dialogs ask for a plan when nothing changed for 300 ms

// ------------------------------------------------------------ the data
const ahead = (min) => new Date(Date.now() + min * 60_000).toISOString();
const headroom = (five = 40, week = 60) => ({
  available: true, guard: { enforcing: true },
  windows: [
    { key: 'five_hour', percent: five, reservePct: 85, unknown: five == null, resetsAt: ahead(180) },
    { key: 'seven_day', percent: week, reservePct: 90, unknown: week == null, resetsAt: ahead(3 * 1440) },
  ],
});
const project = (id, o = {}) => ({ id, name: id, path: `/code/${id}`, state: 'active', heldAt: null, busyStreak: 0, ready: { count: 4, at: ahead(-1) }, ...o });
const candidate = (id, o = {}) => ({ id, name: `Job ${id}`, type: 'claude', enabled: true, plannable: true, notPlannable: null, costPct: 2, samples: 5, source: 'learned', blocked: null, ...o });
const burstPlan = (n, o = {}) => ({
  ok: true, window: 'five_hour', budgetPct: 10, slots: Array.from({ length: n }, (_, i) => ahead(5 + i * 20)),
  projects: [{ id: 'tidepool', name: 'tidepool', readyCount: 4, perRunPct: 2.5, samples: 6, source: 'learned' }],
  estimate: { perRunPct: 2.5, expectedRuns: n, source: 'learned', samples: 6 }, estTotalPct: 2.5 * n, horizonEnd: ahead(180), confidence: 'high', assumptions: [], ...o,
});
const weekPlan = (n) => ({
  ok: true, window: 'seven_day', slots: Array.from({ length: n }, (_, i) => ({ at: ahead(5 + i * 300), jobId: 'j1', estPct: 2 })),
  estTotalPct: 2 * n, horizonEnd: ahead(3 * 1440), confidence: 'high', assumptions: [],
});
const fail = (status, body) => ({ status, body });
let held = 0; // answers a test keeps back on purpose
const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => { held++; return p.finally(() => { held--; }); }, go }; };

const usual = () => ({
  'GET /api/v2/today': { needs: { count: 0, items: [] } },
  'GET /api/v2/overview': { headroom: headroom(), running: { runs: [] } },
  'GET /api/pause': { mode: 'off', until: null },
  'GET /api/v2/guards': { ok: true },
  'POST /api/v2/visits': {},
  'GET /api/projects': { projects: [project('tidepool'), project('kite', { state: 'paused' })], bd: null, roots: ['/h/code'] },
  'GET /api/bursts': { active: null, bursts: [] },
  'GET /api/v2/plan-candidates?window=seven_day': {
    window: 'seven_day', usage: { percent: 60 }, slotMax: 200,
    jobs: [candidate('j1'), candidate('j2', { enabled: false, source: 'assumed', costPct: 1 }), candidate('sh', { type: 'command' }),
      candidate('b1', { plannable: false, notPlannable: { code: 'bead_backed', message: 'x' } })],
  },
  'GET /api/jobs/tokens?days=7': { byJob: { j1: { tokens: 38_000 } } },
  'GET /api/jobs': { jobs: [
    { id: 'j1', name: 'Photo backup', params: {}, enabled: true }, { id: 'jb', name: 'tidepool: Undo', params: { _beadId: 'td-9', _projectId: 'tidepool', _beadTitle: 'Undo works' } },
  ] },
  'GET /api/runs?limit=30': { runs: [{ id: 'r1', jobId: 'j1', status: 'fail', startedAt: ahead(-60) }, { id: 'r2', jobId: 'jb', status: 'ok', beadOutcome: 'handed-back', startedAt: ahead(-90) },
    { id: 'r3', jobId: 'jb', status: 'ok', beadOutcome: 'stranded', startedAt: ahead(-120) }] },
  'GET /api/sessions': { sessions: [{ id: 's1', customTitle: 'Tide <b>tables</b>', cwd: '/h/code/tidepool' }] },
  'POST /api/bursts/plan': burstPlan(4),
  'POST /api/budget/plan': weekPlan(9),
});

let world = usual();
let calls = [];
let down = false;
globalThis.fetch = async (path, init = {}) => {
  const name = `${init.method} ${path}`;
  const body = init.body && JSON.parse(init.body);
  calls.push({ name, body });
  if (down) throw new TypeError('refused');
  let out = world[name];
  // What the pages under a dialog ask for has its own tests.
  if (out === undefined) { assert.ok(name.startsWith('GET '), `unexpected write: ${name}`); out = fail(404, { error: 'not here' }); }
  if (typeof out === 'function') out = await out(body);
  const bad = Number.isInteger(out.status) && 'body' in out;
  return { ok: !bad, status: bad ? out.status : 200, text: async () => JSON.stringify(bad ? out.body : out) };
};
const sent = (name) => calls.filter((c) => c.name === name).map((c) => c.body);
const wrote = () => calls.filter((c) => !/^GET |\/visits$|\/plan$/.test(c.name)).map((c) => c.name);

// ------------------------------------------------------------ the page
// The polls of the pages stand still: each test says when something is read.
const polls = [];
globalThis.setInterval = (fn, ms) => { polls.push({ fn, ms }); return 0; };
localStorage.setItem('cs.token', 'a'.repeat(64));
history.replaceState(null, '', '/v3#settings');
await import('../public/v3/main.js');
const { openBurst, openWeek, openAdd } = await import('../public/v3/dialogs.js');
await settle();
const framePoll = async () => { polls.find((p) => p.ms === 15_000).fn(); await settle(); };

const dialog = () => $('dialog');
const key = (k, o = {}) => {
  const ev = new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o });
  (document.activeElement ?? document.body).dispatchEvent(ev);
  return ev;
};
const press = async (node) => { assert.ok(node, 'the control is there'); assert.equal(node.disabled ?? false, false, 'and is on'); node.focus(); node.click(); await settle(); };
const act = (name, v) => $$(`dialog [data-act="${name}"]`).find((n) => v === undefined || n.dataset.v === v);
const last = () => $('dialog .ft .btn:last-child');
const type = async (node, value) => { node.value = value; node.dispatchEvent(new window.Event('input', { bubbles: true })); await settle(); };
/** The wait for a plan, and then for its answer: on a busy machine it comes later than that. */
const planned = async () => {
  await settle(PLAN_WAIT);
  for (const end = Date.now() + 3000; dialog() && !held && text(last()) === 'One moment…' && Date.now() < end;) await settle();
};

/** Start again: no dialog, the usual answers, the focus on the search button. */
async function fresh(t, change = {}) {
  world = { ...usual(), ...change };
  down = false;
  localStorage.setItem('cs.token', 'a'.repeat(64));
  await framePoll();
  $('#toast').innerHTML = '';
  $('[data-act="search"]').focus();
  calls = [];
  t.after(async () => {
    down = false;
    if (dialog()) { key('Escape'); await settle(); }
    assert.equal(dialog(), null, 'Escape closes what is open');
    if (location.hash !== '#settings') { location.hash = '#settings'; await settle(); }
  });
}

// ------------------------------------------------------------ a burst
test('the last step says how many runs will start', async (t) => {
  await fresh(t);
  openBurst();
  await planned();
  assert.equal(text(last()), 'Start up to 4 runs');
  assert.match(words('dialog'), /Claims up to 4 beads from tidepool, one at a time · stops at 50% measured/);
  assert.deepEqual(wrote(), [], 'and nothing has started');

  world['POST /api/bursts/plan'] = burstPlan(1);
  await type($('dialog input[type=range]'), '3');
  assert.equal(last().disabled, true, 'an old plan cannot be started');
  await planned();
  assert.equal(text(last()), 'Start up to 1 run');
  assert.equal(sent('POST /api/bursts/plan').at(-1).budgetPct, 3);
});

test('a burst: what is free, what it may use, and the very plan that was shown', async (t) => {
  await fresh(t, { 'POST /api/bursts': { ok: true, burst: {} } });
  openBurst();
  await planned();
  assert.match(words('dialog'), /Your 15% reserve stays\./);
  const range = $('dialog input[type=range]');
  assert.deepEqual([range.min, range.max, range.value], ['1', '45', '10'], '85 minus 40 is free');
  assert.deepEqual($$('dialog .bl li').map(text), ['tidepool4 ready, about 2.5% a run', 'kitepaused']);
  assert.equal($$('dialog .bl input').length, 1, 'only an active project can be picked');
  const { slots } = world['POST /api/bursts/plan'];
  await press(last());
  assert.deepEqual(sent('POST /api/bursts'), [{ window: 'five_hour', budgetPct: 10, projectIds: ['tidepool'], slots, maxRuns: null, minGapMin: null }]);
  assert.equal(dialog(), null);
  assert.match(words('#toast'), /^Burst started: up to 4 runs\./);
});

test('a burst says when fewer beads are ready than it has room for', async (t) => {
  await fresh(t, { 'POST /api/bursts/plan': burstPlan(6) });
  openBurst();
  await planned();
  assert.match(words('dialog'), /Only 4 are ready now\./);
});

test('a burst that cannot be: the reason of LaunchBox, in words, and no button', async (t) => {
  await fresh(t, { 'POST /api/bursts/plan': fail(400, { ok: false, reason: 'five_hour is at 86% and the guard reserves everything past 85% — nothing to plan' }) });
  openBurst();
  await planned();
  assert.match(words('dialog'), /No burst is possible right now\. The 5-hour window is at 86%/);
  assert.deepEqual([text(last()), last().disabled], ['Nothing fits', true]);
  await press(act('pick', 'tidepool'));
  await planned();
  assert.match(words('dialog'), /Pick at least one project\./);
  assert.equal(sent('POST /api/bursts/plan').length, 1, 'no plan is asked for nothing');
});

test('a burst does not start while LaunchBox is paused', async (t) => {
  await fresh(t, { 'GET /api/pause': { mode: 'hold', until: null } });
  openBurst();
  await planned();
  assert.match(words('dialog'), /LaunchBox is paused/);
  assert.equal(last().disabled, true);
});

test('a project on hold can be picked, but is not picked for you; one project can be asked for', async (t) => {
  await fresh(t, { 'GET /api/projects': { projects: [project('tidepool', { heldAt: ahead(-5) }), project('lantern'), project('kite')], roots: [] } });
  openBurst();
  await planned();
  assert.deepEqual($$('dialog .bl input').map((n) => n.checked), [false, true, true]);
  assert.match(text($('dialog .bl li')), /On hold/);
  key('Escape');
  openBurst({ projectId: 'kite' });
  await planned();
  assert.deepEqual(sent('POST /api/bursts/plan').at(-1).projectIds, ['kite']);
});

test('a burst that runs is shown instead, and can be stopped', async (t) => {
  await fresh(t, {
    'GET /api/bursts': { active: { id: 'b1', runs: 2, startPct: 40, currentPct: 44, budgetPct: 10, slots: [ahead(5)] } },
    'POST /api/bursts/b1/cancel': { ok: true },
  });
  openBurst();
  await planned();
  assert.match(words('dialog'), /2 runs started, 4% of 10% used\./);
  assert.deepEqual(sent('POST /api/bursts/plan'), []);
  await press(act('stop-burst'));
  assert.deepEqual(wrote(), ['POST /api/bursts/b1/cancel']);
  assert.equal(words('#toast'), 'No more beads start from the burst.');
});

test('a refused start stays in the dialog, says why and asks for a new plan', async (t) => {
  await fresh(t, { 'POST /api/bursts': fail(400, { errors: ['this plan has expired — re-plan and confirm again'] }) });
  openBurst();
  await planned();
  await press(last());
  await planned();
  assert.match(words('dialog'), /This plan has expired/);
  assert.equal(sent('POST /api/bursts/plan').length, 2);
  assert.equal(last().disabled, false);
});

test('an answer to an older question is dropped', async (t) => {
  const slow = later();
  await fresh(t, { 'POST /api/bursts/plan': slow.reply });
  openBurst();
  await planned();
  world['POST /api/bursts/plan'] = burstPlan(2);
  await type($('dialog input[type=range]'), '5');
  await planned();
  slow.go(burstPlan(9));
  await settle();
  assert.equal(text(last()), 'Start up to 2 runs');
});

// ------------------------------------------------------------ the week
test('the week: who may run more, what it makes, and the plan goes back as it came', async (t) => {
  await fresh(t, { 'POST /api/budget/plan/apply': { ok: true, added: 9, jobs: [], enabled: ['Job j2'] } });
  openWeek();
  await planned();
  assert.deepEqual($$('dialog .bl input').map((n) => [n.dataset.v, n.checked]), [['j1', true], ['j2', false], ['sh', false]], 'what is on, and is Claude');
  assert.match(text($$('dialog .bl li')[0]), /^38k.*about 2% a run$/);
  assert.match(text($$('dialog .bl li')[1]), /switches it on/);
  assert.match(words('dialog'), /1 job that LaunchBox made/);
  assert.match(words('dialog'), /9 extra runs until .+, about 18% of the week\./);
  assert.equal(text(last()), 'Create 9 runs');
  assert.equal($$('dialog details li').length, 9, 'each start is listed');
  assert.match(text($('dialog details li')), /Job j1.*62\.00%/);
  const ask = sent('POST /api/budget/plan')[0];
  assert.deepEqual([ask.window, ask.targetPct, ask.jobIds, ask.maxConcurrent], ['seven_day', 30, ['j1'], 1]);
  assert.equal(ask.minGapMin, 22, 'three days in at most 200 starts');
  assert.deepEqual(wrote(), []);
  await press(last());
  assert.deepEqual(sent('POST /api/budget/plan/apply'), [{ slots: world['POST /api/budget/plan'].slots.map(({ at, jobId }) => ({ at, jobId })) }]);
  assert.equal(words('#toast'), '9 runs are planned. Switched on: Job j2.');
});

test('while Touch ID waits nothing closes the dialog; a refusal keeps the plan', async (t) => {
  const touch = later();
  await fresh(t, { 'POST /api/budget/plan/apply': touch.reply });
  openWeek();
  await planned();
  last().focus();
  last().click();
  await settle();
  assert.deepEqual([text(last()), last().disabled], ['Waiting for Touch ID…', true]);
  assert.ok(dialog().contains(document.activeElement), 'the focus stays inside');
  assert.ok($$('dialog input').every((n) => n.disabled));
  key('Escape');
  dialog().click();
  dialog().dispatchEvent(new window.Event('cancel', { cancelable: true }));
  assert.ok(dialog());
  touch.go(fail(403, { error: 'no', code: 'approval_denied' }));
  await settle();
  assert.match(words('dialog'), /Touch ID was cancelled\. Nothing was planned\./);
  assert.deepEqual([text(last()), last().disabled], ['Create 9 runs', false]);
  assert.equal(document.activeElement, last());
  assert.ok($$('dialog input').every((n) => !n.disabled));
});

test('the week without a job says so', async (t) => {
  await fresh(t, { 'GET /api/v2/plan-candidates?window=seven_day': { jobs: [], slotMax: 200 } });
  openWeek();
  await planned();
  assert.match(words('dialog'), /No job can be planned yet/);
  assert.equal(last().disabled, true);
});

// ------------------------------------------------------------ a project
test('add a project: a wrong path is said at the field, a good one opens the project', async (t) => {
  await fresh(t, { 'POST /api/projects': fail(400, { error: '/h/x does not exist' }) });
  openAdd();
  await settle();
  const path = $('#d-path');
  assert.equal(document.activeElement, path);
  assert.match(words('dialog'), /Adding it starts nothing\. You activate it after\./);
  await type(path, 'my-app');
  await press(last());
  assert.equal(words('#d-path-err'), 'Type the whole path of the folder.');
  assert.equal(path.getAttribute('aria-invalid'), 'true');
  assert.deepEqual(wrote(), [], 'a relative path would mean a folder of LaunchBox itself');
  await type(path, ' ~/x ');
  assert.equal($('#d-path-err').hidden, true);
  await press(last());
  assert.equal(words('#d-path-err'), '/h/x does not exist');
  assert.equal(document.activeElement, path);
  assert.equal(path.value, ' ~/x ', 'what was typed stays');

  world['POST /api/projects'] = { project: project('x', { state: 'pending' }), errors: [] };
  $('dialog form').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
  await settle();
  assert.deepEqual(sent('POST /api/projects'), [{ path: '~/x' }, { path: '~/x' }]);
  assert.equal(dialog(), null);
  assert.equal(location.hash, '#projects/x');
  assert.equal(words('#toast'), 'x is added. It is not active yet.');
});

test('look in the project folders: it says what it adds first, then what it found', async (t) => {
  await fresh(t, { 'POST /api/projects/discover': { roots: ['/h/code'], found: [
    { project: project('new', { name: 'new <i>', state: 'pending' }), created: true, errors: [] }, { project: project('tidepool'), created: false, errors: [] }] } });
  openAdd();
  await settle();
  assert.match(words('dialog'), /Adds every folder with a \.scheduler\.json in \/h\/code\. None of them is activated\./);
  assert.deepEqual(wrote(), []);
  await press(act('discover'));
  assert.deepEqual($$('dialog .bl li').map(text), ['new <i>/code/newadded', 'tidepool/code/tidepoolwas here already']);
  assert.equal($('dialog i'), null, 'a name is text');
});

test('without a project folder it leads to Settings', async (t) => {
  await fresh(t, { 'GET /api/projects': { projects: [], roots: [] } });
  openAdd();
  await settle();
  assert.equal(act('discover'), undefined);
  assert.equal($('dialog a').getAttribute('href'), '#settings');
});

// ------------------------------------------------------------ the frame of a dialog
test('a dialog is modal, keeps the focus inside, and gives it back', async (t) => {
  await fresh(t);
  const before = modals;
  openBurst();
  await planned();
  assert.equal(modals, before + 1);
  assert.equal(dialog().getAttribute('aria-label'), 'Plan a burst');
  assert.equal(document.activeElement, $('dialog input[type=range]'));
  last().focus();
  assert.equal(key('Tab').defaultPrevented, true);
  assert.equal(document.activeElement, $('dialog input[type=range]'), 'from the last to the first');
  key('Tab', { shiftKey: true });
  assert.equal(document.activeElement, last(), 'and back');
  openWeek();
  assert.equal($$('dialog').length, 1, 'one at a time');

  // A page may draw the button that had the focus again meanwhile, so it is a new one.
  const old = $('[data-act="search"]');
  old.replaceWith(old.cloneNode(true));
  assert.notEqual($('[data-act="search"]'), old);
  key('Escape');
  assert.equal(dialog(), null);
  assert.equal(document.activeElement, $('[data-act="search"]'));
});

test('a click beside the box closes it, one that began inside does not', async (t) => {
  await fresh(t);
  openAdd();
  $('#d-path').dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  dialog().click();
  assert.ok(dialog(), 'text was selected with the mouse');
  dialog().dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  dialog().click();
  assert.equal(dialog(), null);
});

test('LaunchBox stops answering: the dialog says so, its button is off, and it goes on after', async (t) => {
  await fresh(t);
  openBurst();
  await planned();
  down = true;
  await framePoll();
  assert.match(words('dialog'), /LaunchBox is not answering\./);
  assert.equal(last().disabled, true);
  await type($('dialog input[type=range]'), '6');
  await planned();
  down = false;
  await framePoll();
  await planned();
  assert.doesNotMatch(words('dialog'), /not answering/);
  assert.deepEqual([text(last()), last().disabled], ['Start up to 4 runs', false]);
});

test('every control that writes is marked, in each dialog', async (t) => {
  await fresh(t);
  for (const [open, acts] of [[openBurst, ['send']], [openWeek, ['send']], [openAdd, ['add', 'discover']]]) {
    open();
    await planned();
    for (const name of acts) assert.ok(act(name).hasAttribute('data-mutating'), name);
    key('Escape');
  }
});

// ------------------------------------------------------------ search or do
const rows = () => $$('dialog [role=option]').map((n) => [...n.children].map(text));
const chosen = () => text($('dialog [aria-selected="true"]').firstElementChild);
const search = async (q) => {
  key('k', { metaKey: true });
  await settle();
  if (q) await type($('dialog input'), q);
};

test('Cmd+K and the search button open the list; it finds pages, projects, jobs, runs and actions', async (t) => {
  await fresh(t);
  await press($('#side [data-act="search"]'));
  assert.ok($('dialog .pal'));
  assert.equal(document.activeElement, $('dialog input'));
  key('k', { metaKey: true });
  assert.equal(dialog(), null, 'the same keys close it');
  await search();
  const all = rows();
  for (const want of [['Go to Runs', 'Page'], ['Plan a burst', 'Control'], ['Plan this week', 'Jobs'], ['Add a project', 'Projects'], ['New job', 'Jobs'],
    ['Pause', 'Control'], ['Run Photo backup', 'Job'], ['Photo backup', 'Job'], ['Undo works', 'Bead'], ['tidepool', 'Project'], ['Tide <b>tables</b>', 'Session']]) {
    assert.ok(all.some((r) => r[0] === want[0] && r[1] === want[1]), want.join(', '));
  }
  assert.ok(all.some(([name, kind]) => name === 'Photo backup' && /^Run, failed, /.test(kind)));
  assert.ok(all.some(([name, kind]) => name === 'Undo works' && /^Run, handed back, /.test(kind)));
  assert.ok(all.some(([name, kind]) => name === 'Undo works' && /^Run, stuck, /.test(kind)), 'as the Runs page calls it');
  assert.ok(!all.some(([name]) => /^Run .*Undo/.test(name)), 'a bead is started by its own rules');
});

test('arrows move and stop at the ends, Enter goes there, every word must match', async (t) => {
  await fresh(t);
  await search('go to');
  assert.equal(chosen(), 'Go to Today');
  key('ArrowUp');
  assert.equal(chosen(), 'Go to Today');
  key('ArrowDown');
  assert.equal(chosen(), 'Go to Runs');
  const input = $('dialog input');
  assert.equal($(`#${input.getAttribute('aria-activedescendant')}`).getAttribute('aria-selected'), 'true');
  await type(input, 'project TIDE');
  assert.deepEqual(rows(), [['tidepool', 'Project']]);
  await type(input, 'zzz');
  assert.match(words('dialog'), /Nothing matches\./);
  key('Enter');
  assert.ok(dialog(), 'Enter on nothing does nothing');
  await type(input, 'project tide');
  assert.equal(key('Enter').defaultPrevented, true);
  assert.equal(dialog(), null);
  assert.equal(location.hash, '#projects/tidepool');
  assert.equal(document.activeElement, $('#main'));
  await settle();
});

test('the choice stays the same when more is read', async (t) => {
  const slow = later();
  await fresh(t, { 'GET /api/projects': slow.reply });
  await search('photo');
  key('ArrowDown');
  key('ArrowDown');
  const mine = text($('dialog [aria-selected="true"]'));
  assert.match(mine, /Run, failed/, 'a run stands after the projects');
  slow.go({ projects: [project('photo-one'), project('photo-two')], roots: [] });
  await settle();
  assert.ok(rows().some(([name]) => name === 'photo-one'));
  assert.equal(text($('dialog [aria-selected="true"]')), mine);
});

test('Escape closes the list and gives the focus back', async (t) => {
  await fresh(t);
  $('.state-btn').focus();
  await search('x');
  key('Escape');
  assert.equal(dialog(), null);
  assert.equal(document.activeElement, $('.state-btn'));
});

test('an action opens its dialog, and closing that gives the focus to where it all began', async (t) => {
  await fresh(t);
  await search('plan a burst');
  key('Enter');
  await planned();
  assert.equal(dialog().getAttribute('aria-label'), 'Plan a burst');
  key('Escape');
  assert.equal(document.activeElement, $('[data-act="search"]'));
});

test('a job is started from the list, and a pause is told', async (t) => {
  await fresh(t, { 'POST /api/jobs/j1/run': { id: 'r9', status: 'running' } });
  await search('run photo');
  await press($('dialog [role=option]'));
  assert.deepEqual(wrote(), ['POST /api/jobs/j1/run']);
  assert.equal(words('#toast'), 'Photo backup runs now.');
  world['POST /api/jobs/j1/run'] = { id: null, status: 'skipped', meta: { skipReason: 'paused (soft)' } };
  await search('run photo');
  key('Enter');
  await settle();
  assert.equal(words('#toast'), 'LaunchBox is paused, so Photo backup did not start.');
});

test('pause and look use the frame; “Stop everything now” only opens the menu at it', async (t) => {
  await fresh(t, { 'PUT /api/pause': { mode: 'soft', until: null } });
  await search('switch to');
  key('Enter');
  assert.equal(document.documentElement.dataset.theme, 'dark');
  await search('stop everything');
  await press($('dialog [role=option]'));
  assert.deepEqual(wrote(), [], 'one Enter too many must not end the runs');
  assert.equal(document.activeElement, $('.menu [data-v="hard"]'));
  key('Escape');
  await search('pause');
  key('Enter');
  await settle();
  assert.deepEqual(sent('PUT /api/pause'), [{ mode: 'soft' }]);
  world['GET /api/pause'] = { mode: 'soft', until: null };
  await framePoll();
  await search();
  const names = rows().map(([name]) => name);
  assert.ok(names.includes('Resume') && !names.includes('Pause') && !names.includes('Plan a burst'));
});

test('while LaunchBox does not answer the pages are still found, and nothing is sent', async (t) => {
  await fresh(t);
  await search();
  key('Escape');
  down = true;
  await framePoll();
  calls = [];
  await search();
  assert.match(words('dialog'), /something may be missing/);
  await type($('dialog input'), 'run photo');
  key('Enter');
  await settle();
  assert.deepEqual(wrote(), []);
  assert.equal(words('#toast'), 'LaunchBox is not answering.');
});
