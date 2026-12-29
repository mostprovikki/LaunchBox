// The Today page of /v3 (claude-scheduler-6ei.9): the headline, the two cards, the
// dial, what runs now, the spend. First the pure rules of today-logic.js, then the
// page in jsdom. The answers have the shapes of GET /api/v2/today and
// GET /api/v2/overview; one test draws what the real server says.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { tmpData, extensions, fakeSpawn, waitFor } from './helpers.js';
import { ensureDirs } from '../lib/paths.js';
import { openDb, createJob } from '../lib/db.js';
import { createRunner } from '../lib/runner.js';
import { createScheduler } from '../lib/scheduler.js';
import { createPauseController } from '../lib/pause.js';
import { ensureToken } from '../lib/token.js';
import { createApp } from '../server.js';
import {
  greeting, headline, sinceCard, nextCard, dialModel, runningRows, spendRows, isFirstUse, took,
} from '../public/v3/pages/today-logic.js';

// A Thursday morning, in the time zone of this machine.
const at = (h, m = 0, days = 0) => new Date(2026, 11, 24 + days, h, m).toISOString();
const NOW = Date.parse(at(8, 42));

const fiveHour = (percent, o = {}) => ({
  key: 'five_hour', label: '5-hour window', reservePct: 85, warnPct: 70, critPct: 85, percent, unknown: percent == null, resetsAt: at(10, 40), ...o,
});
const week = (percent, o = {}) => ({
  key: 'seven_day', label: 'Week', reservePct: 90, warnPct: 70, critPct: 85, percent, unknown: percent == null, resetsAt: at(6, 0, 3), ...o,
});
const headroom = (five = 46, wk = 41, o = {}) => ({
  asOf: at(8, 40), available: true, stale: false,
  guard: { enforcing: true, why: null, reserveFiveHourPct: 85, reserveWeeklyPct: 90, pauseOnWarning: true },
  windows: [fiveHour(five), week(wk)], modelWindows: [], display: 'banner', ...o,
});
const UNKNOWN = headroom(null, null, { available: false, guard: { enforcing: false, why: 'usage unavailable for this session' } });

const fire = (jobId, jobName, when, o = {}) => ({
  jobId, jobName, at: when, unknown: !when, admitted: true, blockedBy: { pause: null, budget: null }, ...o,
});
const next = (o = {}) => ({ fires: [], readyBeads: 0, startsWhenRoom: 0, blockedBy: null, ...o });
const group = (title, outcome, tries = 1) => ({
  kind: 'bead', title, projectName: 'tidepool', beadId: 'td-1', jobId: 'j', runId: 'r', outcome, tries, at: at(7),
});
const since = (counts = {}, groups = [], from = at(22, 0, -1)) => ({
  from, counts: { finished: 0, failed: 0, handedBack: 0, notRun: 0, ...counts }, groups,
});
const todayOf = (o = {}) => ({
  asOf: at(8, 42), since: since({ finished: 1, handedBack: 3 }), next: next(), needs: { count: 3, items: [] }, errors: [], ...o,
});
const overviewOf = (o = {}) => ({
  headroom: headroom(), pause: { mode: 'off', until: null, stopping: [] }, attention: { items: [] },
  next24h: { fires: [], beyond: [], disabledNeverFireCount: 5 }, running: { runs: [] }, today: { total: 4 },
  automation: { available: true, projects: [{ id: 'p1', name: 'tidepool', state: 'active', reasons: [] }] },
  spend: { sinceVisit: { pct: null, from: null }, last7: { pct: 0, byProject: [] } }, ...o,
});

// ------------------------------------------------------------ the dial

test('while Today is read, the greeting fits the hour', () => {
  const at = (h) => greeting(new Date(2026, 11, 29, h, 0));
  assert.deepEqual([3, 5, 11, 12, 17, 18].map(at), ['Good evening', 'Good morning', 'Good morning', 'Good afternoon', 'Good afternoon', 'Good evening']);
});

test('an unknown budget is never drawn as 0%', () => {
  for (const h of [UNKNOWN, null, headroom(null, 41)]) {
    const d = dialModel(h);
    assert.equal(d.known, false);
    assert.equal(d.big, 'Not known');
    assert.doesNotMatch(JSON.stringify([d.big, d.small, d.say, d.label]), /\d%/);
  }
  assert.equal(dialModel(UNKNOWN).small, 'last try 08:40');
  assert.deepEqual(dialModel(UNKNOWN).week, { text: 'not known', width: null, line: null, warn: false });
});

test('the dial: what is free above the reserve, and until when', () => {
  const d = dialModel(headroom(46, 41));
  assert.deepEqual([d.known, d.used, d.kept], [true, 46, 15]);
  assert.deepEqual([d.big, d.small, d.say], ['39%', 'free until 10:40', '46% used, 15% kept for you']);
  assert.equal(d.label, '39% free until 10:40, 46% used, 15% kept for you');
  assert.deepEqual(d.week, { text: '41%', width: 41, line: 90, warn: false });
  assert.equal(dialModel(headroom(46, 75)).week.warn, true);

  const full = dialModel(headroom(91));
  assert.deepEqual([full.big, full.small], ['0%', 'free, resets 10:40']);
  assert.equal(dialModel(headroom(84.6)).big, '<1%', 'a little is not nothing');
});

test('the dial: a guard that is off keeps nothing, an old reading says so, no reset time is no time', () => {
  const off = dialModel(headroom(46, 41, { guard: { enforcing: false, why: 'guard is off' } }));
  assert.deepEqual([off.big, off.kept, off.say, off.week.line], ['54%', 0, '46% used, nothing is kept for you', null]);
  assert.equal(dialModel(headroom(46, 41, { stale: true })).say, '46% used at the last good reading');
  const h = headroom();
  h.windows[0].resetsAt = null;
  assert.equal(dialModel(h).small, 'free');
});

// ------------------------------------------------------------ the words

test('the headline: words up to nine, then digits', () => {
  assert.equal(headline(0), 'Nothing needs you');
  assert.equal(headline(1), 'One thing needs you');
  assert.equal(headline(3), 'Three things need you');
  assert.equal(headline(9), 'Nine things need you');
  assert.equal(headline(10), '10 things need you');
  assert.equal(headline(0, 1), 'Nothing else needs you', 'a project that could not be read may hide one');
  assert.equal(headline(2, 1), 'Two things need you');
});

test('how long a run has taken', () => {
  assert.deepEqual([0, 59_000, 60_000, 21.9 * 60_000, 65 * 60_000, -5].map(took),
    ['under a minute', 'under a minute', '1 min', '21 min', '1 h 5 min', 'under a minute']);
});

test('since the last visit: beads are counted, runs are not; 33 tries are said', () => {
  const c = sinceCard(since({ finished: 8, handedBack: 3 }, [group('Undo works after a save', 'finished'), group('Lantern colours', 'handedBack', 33)]), NOW);
  assert.equal(c.title, 'Since you last looked, yesterday 22:00');
  assert.deepEqual(c.nums.map((x) => [x.n, x.text, x.filter]), [[8, 'finished', 'ok'], [3, 'handed back', 'bad']]);
  assert.equal(c.more, 'Lantern colours was tried 33 times');
  assert.equal(sinceCard(since({ finished: 1 }, [group('A', 'finished', 2)]), NOW).more, null, 'twice is nothing special');
  assert.deepEqual(sinceCard(since({ failed: 1, notRun: 2 }), NOW).nums.map((x) => [x.text, x.filter]), [['failed', 'bad'], ['did not run', 'none']]);
  assert.equal(sinceCard(since({}, [], null), NOW).title, 'The last 10 hours', 'no visit before this one');
});

// ------------------------------------------------------------ what starts next

const card = (n, o = {}) => nextCard({ next: next(n), overview: overviewOf(o), now: NOW });

test('next: the first three starts, how many more, and the beads', () => {
  const fires = [
    fire('j1', 'Dependency check', at(9)), fire('j3', 'Refactor pass', at(13)), fire('j4', 'Docs', at(14)),
    fire('j5', 'Lint', at(18, 30)), fire('j6', 'Too late', at(20)),
  ];
  const c = card({ fires, startsWhenRoom: 1 });
  assert.equal(c.title, 'The next 10 hours');
  assert.deepEqual(c.rows.map((r) => [r.at, r.name, r.note]),
    [['09:00', 'Dependency check', 'in 18 min'], ['13:00', 'Refactor pass', 'in 4 h'], ['14:00', 'Docs', 'in 5 h']]);
  assert.equal(c.more, '1 more by 18:30. 1 bead starts as soon as there is room');
  assert.equal(card({ fires: fires.slice(0, 1) }).more, null);
});

test('next: a start without a time, and one its own limit holds back', () => {
  const c = card({ fires: [fire('j1', 'Big job', at(9), { admitted: false }), fire('j2', 'After the reset', null)] });
  assert.deepEqual(c.rows.map((r) => [r.at, r.note]), [['09:00', 'waits for budget'], ['reset', 'time not known']]);
});

test('next: beads only, later only, and nothing at all', () => {
  assert.equal(card({ startsWhenRoom: 1, readyBeads: 1 }).big, '1 bead will start by itself');
  assert.equal(card({ startsWhenRoom: 2, readyBeads: 2 }).big, '2 beads will start by themselves');

  const later = card({}, { next24h: { fires: [], beyond: [fire('j6', 'Weekly digest', at(17, 0, 1))], disabledNeverFireCount: 0 } });
  assert.deepEqual([later.big, later.text], ['Nothing starts in the next 10 hours', 'Next up: Weekly digest, tomorrow 17:00.']);

  const none = card({});
  assert.deepEqual([none.big, none.text, none.link], ['Nothing will start by itself',
    'No job is switched on, and no ready bead is marked for LaunchBox.', { href: '#projects', text: 'Pick beads' }]);
  assert.match(card({ readyBeads: 2 }).text, /none of the 2 beads you gave to LaunchBox can start without you\.$/);
  assert.equal(card({}, { automation: { available: false, projects: null } }).link.href, '#jobs');
  assert.doesNotMatch(nextCard({ next: next(), overview: null, now: NOW }).text, /No job is switched on/, 'not claimed when it was not read');
});

const RESERVE = { code: 'reserve', windowLabel: '5h', usedPct: 91, message: 'x' };

test('next: a budget that is used up waits for the reset, the last one when there are two', () => {
  const blockedBy = { pause: null, budget: RESERVE };
  const c = card({ blockedBy, startsWhenRoom: 2, fires: [fire('j1', 'A', at(9))] }, { headroom: headroom(91) });
  assert.equal(c.big, 'Waits until 10:40');
  assert.equal(c.text, 'The 5-hour window is used up to your 15% reserve. It resets then, and 2 beads will start.');
  assert.deepEqual(c.rows, [], 'no start is promised');

  const both = card({ blockedBy }, { headroom: headroom(91, 95) });
  assert.equal(both.big, 'Waits until Sunday 06:00');
  assert.equal(both.text, 'The week is used up to your 10% reserve. It resets then.');

  const opus = { kind: 'weekly_scoped', scopeModel: 'Opus', percent: 92, severity: 'warning', isActive: true, resetsAt: at(12) };
  const model = card({ blockedBy: { pause: null, budget: { code: 'bucket_severity', bucket: 'Opus', percent: 92, severity: 'warning' } } },
    { headroom: headroom(40, 40, { modelWindows: [opus] }) });
  assert.deepEqual([model.big, model.text], ['Waits until 12:00', 'Claude warns about the Opus limit, 92% is used. It resets then.']);

  assert.equal(nextCard({ next: next({ blockedBy }), overview: null, now: NOW }).big, 'Waits for the reset');
});

test('next: paused says until when; a Claude that does not start comes first', () => {
  const pause = (mode, until = null) => ({ blockedBy: { pause: { mode, until }, budget: RESERVE }, fires: [fire('j1', 'A', at(9))] });
  assert.deepEqual([card(pause('soft', at(8, 0, 1))).big, card(pause('soft')).text], ['Goes on tomorrow 08:00', 'LaunchBox is paused.']);
  const hold = card(pause('hold'));
  assert.deepEqual([hold.big, hold.text], ['Nothing starts', 'LaunchBox is paused. You can still start a job yourself.']);
  const fault = { automation: { available: true, projects: [{ id: 'p1', reasons: ['claude is not spawnable (ENOENT)'] }] } };
  assert.equal(card(pause('hold'), fault).text, 'Claude does not start on this Mac.');
});

// ------------------------------------------------------------ the side

test('running now, and the spend by project', () => {
  const runs = [{ runId: 'r1', jobName: 'Link check', startedAt: at(8, 21) }, { runId: 'r2', jobName: 'Lint', startedAt: at(8, 42) }];
  assert.deepEqual(runningRows(overviewOf({ running: { runs }, pause: { mode: 'soft', stopping: ['r2'] } }), NOW), [
    { runId: 'r1', name: 'Link check', took: '21 min', note: '' },
    { runId: 'r2', name: 'Lint', took: 'under a minute', note: 'It finishes its step, then stops' },
  ]);
  const p = (projectId, name, pct) => ({ projectId, name, pct });
  const s = spendRows({ last7: { pct: 6.24, byProject: [p('p1', 'tidepool', 3.8), p('p2', null, 1.9), p('p3', 'x', 0), p('p4', 'y', 0.04)] } });
  assert.equal(s.total, '6.2%');
  assert.deepEqual(s.rows.map((r) => [r.name, r.text]), [['tidepool', '3.8%'], ['p2', '1.9%'], ['y', '<0.1%'], ['Other jobs', '0.5%']]);
  assert.equal(spendRows({ last7: { pct: 0, byProject: [] } }), null);
});

test('first use is no project, no job and no history; an engine that is off is not', () => {
  const bare = { automation: { projects: [] }, next24h: { fires: [], beyond: [], disabledNeverFireCount: 0 } };
  const quiet = todayOf({ since: since(), needs: { count: 0, items: [] } });
  assert.equal(isFirstUse(quiet, overviewOf(bare)), true);
  assert.equal(isFirstUse(quiet, null), false);
  assert.equal(isFirstUse(quiet, overviewOf({ ...bare, automation: { projects: null } })), false);
  assert.equal(isFirstUse(quiet, overviewOf({ automation: { projects: [] } })), false, 'a job that is off is a job');
  assert.equal(isFirstUse({ ...quiet, since: since({ finished: 1 }, [group('A', 'finished')]) }, overviewOf(bare)), false);
});

// ------------------------------------------------------------ the page

const PAGE = '<!doctype html><html data-theme="light"><body><aside id="side"></aside><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
const timers = new Map();

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const words = (s) => $(s).textContent.replace(/\s+/g, ' ').trim();
// The page has the real clock, so what depends on "now" is given relative to it.
const inMin = (m) => new Date(Date.now() + m * 60_000).toISOString();
let copies = 0;

// Each test has its own copy of the page, because a page keeps its last answers.
// `world` is what LaunchBox says: a body, a status, or a function that gives a promise.
async function open(t, world = {}) {
  const calls = [];
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  globalThis.fetch = async (path, init) => {
    calls.push(`${init.method} ${path}`);
    if (world.down) throw new TypeError('refused');
    let body = {
      '/api/v2/today': world.today ?? todayOf(), '/api/v2/overview': world.overview ?? overviewOf(), '/api/v2/visits': world.visits ?? {},
    }[path];
    assert.ok(body, `the page asked for ${path}`);
    if (typeof body === 'function') body = await body();
    const status = typeof body === 'number' ? body : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(status < 400 ? body : { error: `broken ${status}` }) };
  };
  history.replaceState(null, '', '/v3');
  $('#toast').innerHTML = '';
  const { default: today } = await import(`../public/v3/pages/today.js?copy=${++copies}`);
  const stop = today({}, $('#page'));
  t.after(() => { stop(); timers.clear(); Object.assign(globalThis, real); });
  await settle();
  return { calls, world, stop, poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); } };
}

test('page: a usual day', async (t) => {
  const { calls } = await open(t, {
    today: todayOf({ since: since({ finished: 1, handedBack: 3 }, [group('A', 'finished')]) }),
    overview: overviewOf({
      running: { runs: [{ runId: 'r8', jobName: 'Import wizard', startedAt: inMin(-21.5) }] },
      spend: { last7: { pct: 5.7, byProject: [{ projectId: 'p1', name: 'tidepool', pct: 3.8 }, { projectId: 'p2', name: 'paper-lantern', pct: 1.9 }] } },
    }),
  });
  assert.equal(calls[0], 'POST /api/v2/visits', 'before the first read, or "since" starts at this visit');
  assert.deepEqual(calls.slice(1).sort(), ['GET /api/v2/overview', 'GET /api/v2/today']);
  assert.equal(words('h1'), 'Three things need you');
  assert.equal(words('.be .nums'), '1finished3handed back');
  assert.match(words('.be > div:nth-child(2)'), /^NextNothing will start by itself.*Pick beads$/);
  assert.equal(words('.arc div'), '39%free until 10:40');
  assert.equal($('[data-part="reserve"]').getAttribute('stroke'), `url(#${$('.arc pattern').id})`, 'the reserve is hatched');
  assert.equal($('#t-dial .meter i').style.width, '41%');
  assert.equal($('#t-dial .meter u').style.left, '90%');
  assert.equal(words('#t-running'), 'Running nowImport wizard21 min');
  assert.equal(words('#t-spend'), 'LaunchBox, last 7 days5.7%tidepool3.8%paper-lantern1.9%');
  assert.equal($('.today').hasAttribute('aria-busy'), false);
  assert.equal($$('.sk').length, 0);
  assert.equal($('#needs').childNodes.length, 0, 'the list is the next bead');
});

test('page: nothing ran, no job is on and no bead was given', async (t) => {
  await open(t, { today: todayOf({ since: since(), needs: { count: 0, items: [] } }) });
  assert.equal(words('h1'), 'Nothing needs you');
  assert.match(words('.be > div'), /^Since you last looked, .*Nothing ran$/);
  assert.equal($$('.be .nums button').length, 0, 'no zeros');
  assert.match(words('.be'), /No job is switched on, and no ready bead is marked for LaunchBox\./);
  assert.equal(words('#t-running'), 'Running nowNothing is running.');
  assert.equal($('#t-spend').hidden, true);
});

test('page: 33 tries of one bead, and 22 finished', async (t) => {
  const { world, poll } = await open(t, { today: todayOf({ since: since({ handedBack: 1 }, [group('Lantern colours', 'handedBack', 33)]) }) });
  assert.equal(words('.be .nums'), '1handed back');
  assert.equal(words('.be .more'), 'Lantern colours was tried 33 times');
  const many = Array.from({ length: 22 }, (_, i) => group(`B${i}`, 'finished'));
  world.today = todayOf({ needs: { count: 22, items: [] }, since: since({ finished: 22 }, many) });
  await poll();
  assert.equal(words('h1'), '22 things need you');
  assert.equal(words('.be .nums'), '22finished');
  assert.equal($('.be .more'), null);
});

test('page: the budget is used up', async (t) => {
  const reset = inMin(118);
  const hhmm = new Date(reset).toTimeString().slice(0, 5);
  const h = headroom(91);
  h.windows[0].resetsAt = reset;
  await open(t, { today: todayOf({ next: next({ blockedBy: { pause: null, budget: RESERVE } }) }), overview: overviewOf({ headroom: h }) });
  assert.match(words('.be > div:nth-child(2) .say'), new RegExp(`^Waits until (tomorrow )?${hhmm}$`));
  assert.equal(words('.arc div'), `0%free, resets ${hhmm}`);
});

test('page: the budget is not known', async (t) => {
  await open(t, { overview: overviewOf({ headroom: UNKNOWN }) });
  assert.equal(words('.arc div'), 'Not knownlast try 08:40');
  assert.doesNotMatch(words('#t-dial'), /\d%/);
  assert.doesNotMatch($('#t-dial .bud').getAttribute('aria-label'), /\d%/);
  assert.equal($('[data-part="used"]'), null, 'nothing is drawn as used');
  assert.equal($('[data-part="reserve"]'), null);
  assert.equal($('#t-dial .meter i'), null);
});

test('page: paused', async (t) => {
  const pause = { mode: 'soft', until: inMin(3 * 24 * 60) };
  await open(t, { today: todayOf({ next: next({ blockedBy: { pause, budget: null } }) }) });
  assert.match(words('.be > div:nth-child(2)'), /^NextGoes on \w+ \d\d:\d\dLaunchBox is paused\.$/);
});

test('page: loading has shapes and no numbers, and a refusal says why', async (t) => {
  let answer;
  const { world, poll } = await open(t, { today: () => new Promise((r) => { answer = r; }) });
  assert.equal($('.today').getAttribute('aria-busy'), 'true');
  assert.match(words('h1'), /^Good (morning|afternoon|evening)$/);
  assert.equal($$('.sk').length, 7, 'six lines and the dial');
  assert.equal($$('.be > div').length, 2);
  assert.doesNotMatch(words('.today'), /\d/);
  answer(501);
  await settle();
  assert.equal($('.today').hasAttribute('aria-busy'), false);
  assert.equal(words('h1'), 'This page could not be read');
  assert.equal(words('#t-note'), 'broken 501');
  world.today = todayOf();
  await poll();
  assert.equal(words('h1'), 'Three things need you');
  assert.equal($('#t-note').hidden, true);
});

test('page: first use, as the real server says it, and then a job', async (t) => {
  const dir = tmpData();
  ensureDirs();
  const db = openDb(join(dir, 'test.db'));
  const runner = createRunner({ db, extensions, spawnFn: fakeSpawn(), notifyFn: () => {} });
  const pause = createPauseController({ db, runner });
  const scheduler = createScheduler({ db, runner, pause });
  const token = ensureToken();
  // The poller and bd, with nothing registered.
  const projects = { readyIdsFor: () => null, readyFor: () => ({ count: null, at: null }), pollSec: () => 60 };
  const app = createApp({
    db, runner, scheduler, extensions, awake: null, pause, token, projects,
    beads: { version: async () => 'bd 1.0' }, branches: { list: async () => [] },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const ask = (path) => async () => {
    const res = await real.fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    return res.ok ? res.json() : res.status;
  };
  const { poll } = await open(t, { today: ask('/api/v2/today'), overview: ask('/api/v2/overview') });
  await waitFor(() => words('h1') === 'Set up LaunchBox'); // a real server answers when it can
  assert.equal(words('h1'), 'Set up LaunchBox');
  assert.equal($('.today').hasAttribute('aria-busy'), false);
  assert.deepEqual($$('.steps h3').map((n) => n.textContent), ['Add a project', 'Activate it', 'Pick beads']);
  assert.deepEqual($$('.steps a').map((a) => a.getAttribute('href')), ['#projects', '#jobs/new']);

  createJob(db, {
    name: 'Lint', type: 'command', cwd: '/w', params: { command: 'true' }, enabled: true, schedule: { type: 'once', at: inMin(30.4) },
  });
  await poll();
  await waitFor(() => words('h1') === 'Nothing needs you');
  assert.equal(words('h1'), 'Nothing needs you');
  assert.match(words('.be > div:nth-child(2)'), /^The next 10 hours\d\d:\d\dLintin 30 min$/);
  assert.equal(words('.arc div b'), 'Not known', 'this server has no usage reading');
});

test('page: a tap on a count opens Runs with that filter; a run and a job open too', async (t) => {
  await open(t, {
    today: todayOf({ since: since({ finished: 1, handedBack: 3, notRun: 1 }), next: next({ fires: [fire('j/1', 'Lint', inMin(20))] }) }),
    overview: overviewOf({ running: { runs: [{ runId: 'r 8', jobName: 'x', startedAt: inMin(-1) }] } }),
  });
  const goes = (node) => { node.click(); return location.hash; };
  assert.deepEqual($$('.be .nums button').map((b) => goes(b.firstElementChild)), ['#runs?filter=ok', '#runs?filter=bad', '#runs?filter=none']);
  assert.equal(goes($('.be li b')), '#jobs/j%2F1');
  assert.equal(goes($('.lrow b')), '#runs/r%208');
});

test('page: what the server says is text, never markup', async (t) => {
  const bad = '<img src=x onerror=alert(1)>"';
  await open(t, {
    today: todayOf({
      since: since({ handedBack: 1 }, [group(bad, 'handedBack', 9)]), next: next({ fires: [fire(bad, bad, inMin(20))] }),
      errors: [{ projectId: bad, projectName: bad, error: 'x' }],
    }),
    overview: overviewOf({
      running: { runs: [{ runId: bad, jobName: bad, startedAt: inMin(-1) }] },
      spend: { last7: { pct: 1, byProject: [{ projectId: 'p', name: bad, pct: 1 }] } },
    }),
  });
  assert.equal($$('.today img').length, 0);
  for (const s of ['.be .more', '.be li b', '.lrow b', '.key .cut', '#t-note b']) assert.ok(words(s).includes(bad), s);
});

test('page: a project that could not be read is named, and the headline does not promise', async (t) => {
  await open(t, { today: todayOf({ needs: { count: 0, items: [] }, errors: [{ projectId: 'p2', projectName: 'paper-lantern', error: 'locked' }] }) });
  assert.equal(words('h1'), 'Nothing else needs you');
  assert.match(words('#t-note'), /^paper-lantern could not be read\. Something in it may need you too\./);
});

test('page: the same answer draws nothing; a new one draws its part, and #needs and the focus stay', async (t) => {
  const { world, poll, calls } = await open(t);
  assert.deepEqual([...timers.keys()].map((k) => k.ms), [8000]);
  const typed = document.createElement('textarea');
  $('#needs').append(typed);
  const handedBack = () => $('.be .nums [data-v="handedBack"]');
  const button = handedBack();
  button.focus();
  await poll();
  assert.equal(handedBack(), button, 'the same node');
  assert.equal(calls.filter((c) => c === 'POST /api/v2/visits').length, 1, 'a poll is not a visit');

  world.today = todayOf({ needs: { count: 4, items: [] }, since: since({ finished: 2, handedBack: 3 }) });
  await poll();
  assert.equal(words('h1'), 'Four things need you');
  assert.equal(words('#side .n.hot'), '4', 'the side bar has the same number');
  assert.equal(words('.be .nums'), '2finished3handed back');
  assert.equal(document.activeElement, handedBack());
  assert.equal($('#needs').firstChild, typed);
});

test('page: the cards take the colours of the theme at once', async (t) => {
  const html = document.documentElement;
  const sky = (hex) => { for (let n = 0; n < 6; n++) html.style.setProperty(`--sky-${n}`, hex); };
  sky('#CBE4F4');
  await open(t);
  const colour = () => $('.be > div').getAttribute('style');
  assert.match(colour(), /--b:rgb\(203,228,244\)/);
  sky('#162444');
  html.dataset.theme = 'dark';
  await settle();
  assert.match(colour(), /--b:rgb\(22,36,68\)/);
  html.dataset.theme = 'light';
  html.removeAttribute('style');
});

test('page: not answering keeps the last answer; one read that fails says so once', async (t) => {
  const { world, poll } = await open(t);
  world.down = true;
  await poll();
  assert.equal(words('h1'), 'Three things need you');
  assert.equal(words('#toast'), '', 'the banner says it');
  world.down = false;
  world.overview = 500;
  await poll();
  assert.equal(words('#toast'), 'broken 500');
  assert.equal(words('.arc div b'), '39%', 'the last reading stays');
  $('#toast').innerHTML = '';
  await poll();
  assert.equal(words('#toast'), '', 'not every eight seconds');
});

test('page: after the reader left, the timer is gone and a late answer draws nothing', async (t) => {
  let answer;
  const { stop, world, poll, calls } = await open(t);
  world.today = () => new Promise((r) => { answer = r; });
  await poll();
  const asked = calls.length;
  await poll();
  assert.equal(calls.length, asked, 'a slow answer is not asked for twice');
  const root = $('.today');
  stop();
  assert.equal(timers.size, 0);
  answer(todayOf({ needs: { count: 7, items: [] } }));
  await settle();
  assert.equal(root.querySelector('h1').textContent, 'Three things need you');
  assert.equal(words('#side .n.hot'), '3');
});

test('page: left before the visit was noted, it asks for nothing more', async (t) => {
  let noted;
  const { stop, calls } = await open(t, { visits: () => new Promise((r) => { noted = r; }) });
  stop();
  noted({});
  await settle();
  assert.deepEqual(calls, ['POST /api/v2/visits']);
});
