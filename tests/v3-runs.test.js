// The Runs page of /v3 (claude-scheduler-6ei.11): the list, one run with its log, the
// stop ladder, and what a poll must leave alone. Rows have the shape of GET /api/runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const PAGE = '<!doctype html><html data-theme="light"><body><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));

// ------------------------------------------------------------ the data
const at = (days, h = 0, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.toISOString(); };
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
// Just after midnight, so "today" is true at every hour the suite runs.
const run = (id, o = {}) => ({
  id, jobId: 'j1', status: 'ok', trigger: 'schedule', createdAt: at(0), startedAt: at(0), finishedAt: at(0),
  durationMs: 5 * 60_000, exitCode: 0, meta: null, beadOutcome: null, logPath: `/logs/${id}.log`, ...o,
});
const on = (days, h, o = {}) => ({ createdAt: at(days, h), startedAt: at(days, h), finishedAt: at(days, h, 5), ...o });
const live = (id, o = {}) => run(id, { status: 'running', createdAt: ago(21), startedAt: ago(21), finishedAt: null, durationMs: null, exitCode: null, ...o });
const bead = (id, o = {}) => run(id, { jobId: 'jb', trigger: 'beads', beadOutcome: 'closed', ...o });
const skipped = (id, o = {}) => run(id, { status: 'skipped', startedAt: null, durationMs: null, exitCode: null, logPath: null, meta: { skipReason: 'paused (hold)' }, ...o });
const JOBS = [
  { id: 'j1', name: 'Photo backup', type: 'command', cwd: '/code/paper-lantern', timeoutMin: 30, params: {} },
  { id: 'j2', name: 'Docs tidy', type: 'claude', cwd: '/code/kite-index/', timeoutMin: 40, params: {} },
  { id: 'jb', name: 'tidepool: Undo works after a save', type: 'claude', cwd: '/wt/x', timeoutMin: 60, params: { _beadId: 'td-4', _projectId: 'p1', _beadTitle: 'Undo works after a save' } },
  { id: 'jt', name: 'Merge triage', type: 'claude', cwd: '/code/tidepool', timeoutMin: 10, params: { _kind: 'triage' } },
];
const EXTENSIONS = [{ id: 'command', runActions: [] }, { id: 'claude', runActions: [{ id: 'resume', label: 'Resume in Terminal', requiresRunMeta: 'sessionId' }] }];
const fail = (status, code, error = `server says ${code}`) => ({ status, body: { code, error } });

// ------------------------------------------------------------ the page
let copies = 0;
/** `replies`: "METHOD path" -> a body, a fail(), a function, or a promise from one. */
async function open(t, runs, { hash = '#runs', logs = {}, replies = {}, narrow = false } = {}) {
  const world = { runs, logs, replies, down: false };
  const calls = [];
  const timers = new Map();
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  window.matchMedia = (q) => {
    assert.equal(q, '(max-width:940px)');
    return { matches: narrow, addEventListener() {}, removeEventListener() {} };
  };
  globalThis.fetch = async (path, init) => {
    const name = `${init.method} ${path}`;
    calls.push({ name, body: init.body && JSON.parse(init.body) });
    if (world.down) throw new TypeError('refused');
    const url = new URL(path, 'http://127.0.0.1');
    const log = url.pathname.match(/^\/api\/runs\/([^/]+)\/log$/);
    let out;
    if (name in world.replies) out = world.replies[name];
    else if (log) out = { raw: world.logs[log[1]] ?? '' };
    else if (url.pathname === '/api/runs') {
      const job = url.searchParams.get('job');
      out = { runs: world.runs.filter((r) => !job || r.jobId === job).slice(0, Number(url.searchParams.get('limit'))) };
    } else out = { '/api/jobs': { jobs: JOBS }, '/api/extensions': { extensions: EXTENSIONS } }[url.pathname];
    assert.ok(out, `the page asked for ${name}`);
    if (typeof out === 'function') out = await out();
    const status = out.body ? out.status : 200;
    return { ok: status < 400, status, text: async () => out.raw ?? JSON.stringify(out.body ?? out) };
  };
  $('#toast').innerHTML = '';
  $('#page').innerHTML = '';
  history.replaceState(null, '', `/v3${hash}`);
  // The real router, a new one for each test, so an address does what it does in the app.
  const n = ++copies;
  let onHash = null;
  const listen = window.addEventListener;
  window.addEventListener = (name, fn, ...more) => { if (name === 'hashchange') onHash = fn; listen.call(window, name, fn, ...more); };
  const router = await import(`../public/v3/router.js?runs=${n}`);
  window.addEventListener = listen;
  const { default: page } = await import(`../public/v3/pages/runs.js?runs=${n}`);
  router.registerRoute('runs', page);
  router.registerRoute('today', (_, host) => { host.innerHTML = '<h1>Today</h1>'; });
  router.startRouter();
  t.after(async () => {
    location.hash = '#today';
    await settle();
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
const items = () => $$('.item').map((n) => text(n.querySelector('b')));
const item = (name) => $$('.item').find((n) => text(n.querySelector('b')) === name);
const acts = () => $$('.ph .acts > *').map(text);
const act = (name) => $(`.ph .acts [data-act="${name}"]`);
const press = async (node) => { assert.ok(node, 'the control is there'); node.focus(); node.click(); await settle(); };
const fact = (name) => text($$('.facts > div').find((n) => text(n.querySelector('dt')) === name).querySelector('dd'));
const search = (q) => { const box = $('input[type=search]'); box.value = q; box.dispatchEvent(new window.Event('input', { bubbles: true })); return box; };
const filter = (name) => press($$('.seg button').find((n) => text(n) === name));

// ------------------------------------------------------------ a poll

test('focus stays on the open run after a poll', async (t) => {
  const { world, poll } = await open(t, [live('r1'), run('r2', { jobId: 'j2' })], { hash: '#runs/r1' });
  const row = item('Photo backup');
  row.focus();
  await poll();
  assert.equal(item('Photo backup'), row, 'the same answer draws nothing');
  assert.equal(document.activeElement, row);

  world.runs = [live('r3', { jobId: 'j2' }), run('r1', { createdAt: ago(21), startedAt: ago(21) }), run('r2', { jobId: 'j2' })];
  await poll();
  assert.notEqual(item('Photo backup'), row, 'the list was drawn again');
  assert.equal(document.activeElement, item('Photo backup'));
  assert.equal(document.activeElement.getAttribute('aria-current'), 'true');
});

test('a poll keeps the search box, its text and the place of the cursor', async (t) => {
  const { world, poll } = await open(t, [run('r1'), run('r2', { jobId: 'j2' })]);
  const box = search('photo');
  box.focus();
  box.setSelectionRange(2, 4);
  world.runs = [run('r3'), ...world.runs];
  await poll();
  assert.deepEqual(items(), ['Photo backup', 'Photo backup']);
  assert.equal($('input[type=search]'), box);
  assert.deepEqual([box.value, document.activeElement, box.selectionStart, box.selectionEnd], ['photo', box, 2, 4]);
});

test('a new try of a bead keeps the focus on its row', async (t) => {
  const { world, poll } = await open(t, [bead('b1', { beadOutcome: 'handed-back' })]);
  item('Undo works after a save').focus();
  world.runs = [bead('b2', { status: 'ok', beadOutcome: 'handed-back', createdAt: at(0, 0, 1), startedAt: at(0, 0, 1) }), ...world.runs];
  await poll();
  assert.equal($$('.item').length, 1);
  assert.match(words('.item'), /td-4, tidepool, 2 tries/);
  assert.equal(document.activeElement, item('Undo works after a save'));
});

test('a poll that changes the actions keeps the focus on the same action', async (t) => {
  const { world, poll } = await open(t, [run('r1', { jobId: 'j2', meta: { sessionId: 's1' } })], { hash: '#runs/r1' });
  act('ext').focus();
  world.runs = [run('r1', { jobId: 'j2', status: 'fail', exitCode: 1, meta: { sessionId: 's1' } })];
  await poll();
  assert.equal(document.activeElement, act('ext'));
});

// ------------------------------------------------------------ the list

test('the list: Now first, then Today, Yesterday and the date', async (t) => {
  await open(t, [
    run('a', { jobId: 'j2' }), live('b', { createdAt: ago(9000), startedAt: ago(9000) }),
    run('c', on(-1, 9)), run('d', on(-40, 9)), run('q', { status: 'queued', startedAt: null, finishedAt: null, durationMs: null }),
  ]);
  const seen = $$('.ls > *').map((n) => (n.matches('.grp') ? `# ${text(n)}` : text(n.querySelector('.st'))));
  const d = new Date(at(-40, 9));
  const month = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][d.getMonth()];
  assert.deepEqual(seen, ['# Now', 'Waiting', 'Running', '# Today', 'Finished', '# Yesterday', 'Finished', `# ${d.getDate()} ${month}`, 'Finished']);
  assert.match(text(item('Docs tidy')), /kite-index/);
});

test('each state has its word, and each filter shows its own', async (t) => {
  await open(t, [
    live('running'), run('queued', { status: 'queued', startedAt: null, finishedAt: null }), live('stopping', { meta: { stopRung: 'SIGINT' } }),
    run('ok'), run('fail', { status: 'fail' }), run('timeout', { status: 'timeout' }), run('killed', { status: 'killed' }),
    run('stopped', { status: 'stopped' }), skipped('skipped'), bead('back', { beadOutcome: 'handed-back' }),
    bead('stuck', { beadOutcome: 'stranded', ...on(-1, 9) }), run('odd', { status: 'odd' }),
  ]);
  const shown = () => $$('.item .st').map(text).sort();
  assert.deepEqual(shown(), ['Did not run', 'Failed', 'Finished', 'Handed back', 'Running', 'Stopped', 'Stopped at once', 'Stopping…', 'Stuck', 'Timed out', 'Unknown', 'Waiting']);
  const want = {
    Now: ['Running', 'Stopping…', 'Waiting'], Problems: ['Failed', 'Handed back', 'Stuck', 'Timed out'],
    Finished: ['Finished'], 'Not run': ['Did not run', 'Stopped', 'Stopped at once'],
  };
  for (const [name, states] of Object.entries(want)) {
    await filter(name);
    assert.deepEqual(shown(), states, name);
    assert.deepEqual($$('.seg [aria-pressed="true"]').map(text), [name]);
    assert.equal(text(document.activeElement), name, 'the filter keeps the focus');
  }
  await filter('All');
  assert.equal(shown().length, 12);
});

test('an address can name the filter, the old name of one, and the job', async (t) => {
  const { go, count } = await open(t, [run('r1'), run('r2', { jobId: 'j2', status: 'fail' })], { hash: '#runs?filter=bad' });
  assert.deepEqual(items(), ['Docs tidy']);
  await go('#runs?status=ok');
  assert.deepEqual(items(), ['Photo backup']);
  await go('#runs?job=j2&filter=all');
  assert.deepEqual(items(), ['Docs tidy']);
  assert.equal(count('GET /api/runs?limit=100&job=j2'), 1);
  assert.match(words('.lh'), /Only Docs tidy/);
  await press(item('Docs tidy'));
  assert.equal(location.hash, '#runs/r2?job=j2', 'opening a run keeps the job');
  await press($('.lh a[href="#runs"]'));
  assert.deepEqual(items(), ['Photo backup', 'Docs tidy']);
});

test('search finds a name, a project and a bead', async (t) => {
  await open(t, [run('r1'), run('r2', { jobId: 'j2' }), bead('b1')]);
  for (const [q, name] of [['BACKUP', 'Photo backup'], ['kite', 'Docs tidy'], ['td-4', 'Undo works after a save']]) {
    search(q);
    assert.deepEqual(items(), [name], q);
  }
});

test('names from the server are text, never markup', async (t) => {
  const evil = '<img src=x onerror=alert(1)>';
  const { go } = await open(t, [run('r1', { status: 'skipped', meta: { skipReason: evil } }), run('r2')], {
    hash: '#runs/r1', logs: { r2: evil },
    replies: { 'GET /api/jobs': { jobs: [{ ...JOBS[0], name: evil, cwd: `/x/${evil.replaceAll('/', '')}` }] } },
  });
  assert.equal($$('#page img').length, 0);
  assert.equal(words('.pane h2'), evil);
  assert.ok(words('.why').includes(evil));
  await go('#runs/r2');
  assert.equal(words('#log'), evil);
  assert.equal($$('#page img').length, 0);
});

// ------------------------------------------------------------ loading, empty, no match, unreadable

test('loading, empty and no match each say so', async (t) => {
  const wait = later();
  const { world, poll } = await open(t, [], { replies: { 'GET /api/runs?limit=100': wait.reply } });
  assert.equal(words('.ls'), 'Reading the runs…');
  assert.equal($('.ls').getAttribute('aria-busy'), 'true');
  wait.go({ runs: [] });
  await settle();
  assert.equal(words('.ls'), 'Nothing has run yetA run shows up here as soon as it starts.');
  assert.equal($('.ls').getAttribute('aria-busy'), null);
  assert.match(words('.pane'), /^Pick a run/);
  world.replies = {};
  world.runs = [run('r1')];
  await poll();
  search('zzz');
  assert.equal(words('.ls'), 'No run matchesTry another word or filter.');
});

test('a list that cannot be read says so, and Try again reads it', async (t) => {
  const { world } = await open(t, [run('r1')], { replies: { 'GET /api/runs?limit=100': fail(500, 'x', 'the disk is full') } });
  assert.match(words('.ls'), /^The runs could not be read.*the disk is full/);
  world.replies = {};
  await press($('.ls [data-act="reload"]'));
  assert.deepEqual(items(), ['Photo backup']);
});

test('while LaunchBox does not answer the last answer stays', async (t) => {
  const { world, poll } = await open(t, [live('r1')], { hash: '#runs/r1', logs: { r1: 'line one' } });
  world.down = true;
  await poll();
  assert.deepEqual(items(), ['Photo backup']);
  assert.equal(words('#log'), 'line one');
});

test('the log: reading, nothing yet, empty, not started, unreadable, and read again', async (t) => {
  const wait = later();
  const { world, poll, go } = await open(t, [
    live('r1'), run('r2'), skipped('r3'), run('r4', { status: 'queued', startedAt: null, finishedAt: null }), run('r5'),
  ], { hash: '#runs/r1', replies: { 'GET /api/runs/r1/log': wait.reply, 'GET /api/runs/r5/log': fail(500, 'x', 'no permission') } });
  assert.equal(words('#r-log'), 'Reading the log…');
  wait.go({ raw: '' });
  await settle();
  assert.equal(words('#r-log'), 'It has not written anything yet.');
  await go('#runs/r2');
  assert.equal(words('#r-log'), 'The log is empty, or its file is gone.');
  await go('#runs/r3');
  assert.equal(words('#r-log'), 'It did not start, so there is no log.');
  await go('#runs/r4');
  assert.equal(words('#r-log'), 'It has not started, so there is no log yet.');
  await go('#runs/r5');
  assert.equal(words('#r-log'), 'The log could not be read. no permission');
  world.replies = {};
  world.logs = { r5: 'here it is' };
  await poll();
  assert.equal(words('#log'), 'here it is');
});

test('a log that is JSON is still shown', async (t) => {
  await open(t, [run('r1')], { hash: '#runs/r1', logs: { r1: '{"a":1}' } });
  assert.equal(words('#log'), '{"a":1}');
});

test('a slow log of the run before never shows under the next one', async (t) => {
  const slow = later();
  const { go } = await open(t, [run('r1'), run('r2')], { hash: '#runs/r1', logs: { r2: 'log of two' }, replies: { 'GET /api/runs/r1/log': slow.reply } });
  await go('#runs/r2');
  slow.go({ raw: 'log of one' });
  await settle();
  assert.equal(words('#log'), 'log of two');
});

// ------------------------------------------------------------ one run

test('a run: status, started, took, started by', async (t) => {
  const { go } = await open(t, [
    run('r1', on(-1, 9)), live('r2', { trigger: 'manual' }), bead('b1'), run('r3', { trigger: 'comet' }), skipped('r4'),
  ], { hash: '#runs/r1' });
  assert.equal(words('.pane h2'), 'Photo backup');
  assert.deepEqual(['Status', 'Started', 'Took', 'Started by'].map(fact), ['Finished', 'Yesterday 09:00', '5 min', 'Its schedule']);
  await go('#runs/r2');
  assert.deepEqual(['Status', 'So far', 'Started by'].map(fact), ['Running', '21 min', 'You']);
  await go('#runs/b1');
  assert.equal(words('.ph p'), 'td-4 in tidepool');
  assert.equal(fact('Started by'), 'LaunchBox, from its bead');
  await go('#runs/r3');
  assert.equal(fact('Started by'), 'comet');
  await go('#runs/r4');
  assert.equal(fact('Took'), 'Not started');
});

test('the reason: each end says why', async (t) => {
  const cases = [
    [{ status: 'fail', exitCode: 2 }, 'It ended with exit code 2.'],
    [{ status: 'timeout' }, 'It ran for 30 minutes, its limit.'],
    [{ status: 'killed' }, 'It was stopped at once.'],
    [{ status: 'killed', startedAt: null }, 'It was stopped before it started.'],
    [{ status: 'stopped', meta: { stopReason: 'stop requested', stopRung: 'SIGINT' } }, 'It was asked to stop, and it did. That is not a failure.'],
    [{ status: 'stopped', meta: { stopReason: 'soft pause', stopRung: 'SIGINT' } }, 'It was asked to stop (soft pause), and it did. That is not a failure.'],
    [{ status: 'stopped', startedAt: null, meta: { stopRung: 'dequeued' } }, 'It was cancelled before it started.'],
    [{ status: 'skipped', startedAt: null, meta: { skipReason: 'paused (hold)' } }, 'paused (hold)'],
    [{ status: 'queued', startedAt: null, finishedAt: null }, 'It waits for a free place.'],
    [{ jobId: 'jb', beadOutcome: 'handed-back' }, 'It ended without saying that the work is done.'],
    [{ jobId: 'jb', beadOutcome: 'stranded' }, 'The run ended, but its bead is still marked as in progress.'],
    [{ status: 'running', meta: { stopRung: 'SIGINT' } }, 'It finishes its step, then stops. If it does not, “Stop now” ends it at once.'],
    [{ status: 'running', meta: { stopRung: 'SIGKILL' } }, 'It did not stop in time, so it is being ended now.'],
  ];
  const { go } = await open(t, cases.map(([o], n) => run(`c${n}`, o)));
  for (const [n, [, why]] of cases.entries()) {
    await go(`#runs/c${n}`);
    assert.equal(words('.why'), why);
  }
});

test('an ok run has no reason', async (t) => {
  await open(t, [run('r1')], { hash: '#runs/r1' });
  assert.equal($('.why'), null);
});

test('the tries of a bead: each one opens, the row stays marked', async (t) => {
  const back = { beadOutcome: 'handed-back' };
  await open(t, [bead('b3', { createdAt: at(0, 0, 2) }), bead('b2', { ...back, createdAt: at(0, 0, 1) }), bead('b1', back), run('r1')], { hash: '#runs/b3' });
  assert.match(words('#r-tries'), /^3 tries/);
  await press($$('.tries button')[1]);
  assert.equal(location.hash, '#runs/b2');
  assert.equal(fact('Status'), 'Handed back');
  assert.equal(document.activeElement.dataset.v, 'b2');
  assert.equal(item('Undo works after a save').getAttribute('aria-current'), 'true');
  await filter('Finished');
  assert.equal($$('.tries li').length, 3, 'a filter hides rows, not the tries of the open run');
});

test('a run that is not in the list is looked for further back, and one that is gone says so', async (t) => {
  const many = Array.from({ length: 100 }, (_, n) => run(`n${n}`));
  const { poll, count, go } = await open(t, [...many, run('old', { jobId: 'j2' })], { hash: '#runs/old', logs: { old: 'old log' } });
  assert.equal(words('.pane h2'), 'Docs tidy');
  assert.equal(words('#log'), 'old log');
  await poll();
  assert.equal(count('GET /api/runs?limit=5000'), 1, 'it has ended, so it is not looked for again');
  await go('#runs/nothere');
  assert.match(words('.pane'), /^This run is not here/);
  await poll();
  assert.equal(count('GET /api/runs?limit=5000'), 2);
});

test('a run whose job is deleted still opens', async (t) => {
  await open(t, [run('r1', { jobId: 'gone', status: 'fail', exitCode: 1 })], { hash: '#runs/r1', logs: { r1: 'x' } });
  assert.equal(words('.pane h2'), 'A deleted job');
  assert.deepEqual(acts(), []);
});

// ------------------------------------------------------------ the log follows

function sizeLog(scrollHeight, clientHeight = 100) {
  for (const [k, value] of Object.entries({ scrollHeight, clientHeight })) Object.defineProperty($('#log'), k, { configurable: true, value });
}
const scrollTo = (top) => { $('#log').scrollTop = top; $('#log').dispatchEvent(new window.Event('scroll')); };

test('a running log follows the run, stops when the owner scrolls up, and goes on at the end', async (t) => {
  const { world, poll } = await open(t, [live('r1')], { hash: '#runs/r1', logs: { r1: 'one\ntwo\n' } });
  const log = $('#log');
  assert.match(words('#r-logh'), /Follows the run/);
  sizeLog(500);
  world.logs.r1 += 'three\n';
  await poll();
  assert.equal(log.textContent, 'one\ntwo\nthree\n');
  assert.equal(log.scrollTop, 500);

  scrollTo(120);
  assert.doesNotMatch(words('#r-logh'), /Follows the run/);
  world.logs.r1 += 'four\n';
  sizeLog(600);
  await poll();
  assert.equal($('#log'), log, 'the same box, so a selection stays');
  assert.equal(log.textContent, 'one\ntwo\nthree\nfour\n');
  assert.equal(log.scrollTop, 120);

  await press($('[data-act="follow"]'));
  assert.equal(log.scrollTop, 600);
  assert.equal(document.activeElement, log, 'the button is gone, so the log has the focus');
  scrollTo(120);
  scrollTo(490);
  assert.match(words('#r-logh'), /Follows the run/, 'at the end it follows again');
});

test('a log grows by its new lines only, and marks the lines that say failure', async (t) => {
  const { world, poll } = await open(t, [live('r1')], { hash: '#runs/r1', logs: { r1: 'one\nexit co' } });
  const first = $('#log').firstChild;
  world.logs.r1 = 'one\nexit code 1\nlast';
  await poll();
  assert.equal($('#log').firstChild, first, 'the old lines were not drawn again');
  assert.equal($('#log').textContent, 'one\nexit code 1\nlast');
  assert.deepEqual($$('#log .e').map(text), ['exit code 1']);
  world.logs.r1 = 'another log';
  await poll();
  assert.equal($('#log').textContent, 'another log');
});

test('a very long log shows its end and says what is left out', async (t) => {
  const lines = Array.from({ length: 5003 }, (_, n) => `line ${n}\n`).join('');
  await open(t, [run('r1')], { hash: '#runs/r1', logs: { r1: lines } });
  assert.ok($('#log').textContent.startsWith('line 3\n'));
  assert.ok($('#log').textContent.endsWith('line 5002\n'));
  assert.match(words('#r-log'), /The first 3 lines are left out\. The whole log is in \/logs\/r1\.log/);
});

test('an ended run reads its log once more and then no more', async (t) => {
  const { world, poll, count } = await open(t, [live('r1')], { hash: '#runs/r1', logs: { r1: 'one' } });
  world.runs = [run('r1', { finishedAt: ago(1) })];
  world.logs.r1 = 'one\nthe last line';
  await poll();
  assert.match(words('#log'), /the last line$/);
  assert.doesNotMatch(words('#r-logh'), /Follows/);
  const n = count('GET /api/runs/r1/log');
  await poll();
  assert.equal(count('GET /api/runs/r1/log'), n);
});

// ------------------------------------------------------------ what a run offers

test('stop has two steps: finish the step, then stop at once with two taps', async (t) => {
  const { world, wrote } = await open(t, [live('r1')], { hash: '#runs/r1' });
  assert.deepEqual(acts(), ['Stop after this step', 'Stop now']);
  for (const n of $$('.ph .acts button')) assert.ok(n.hasAttribute('data-mutating'));
  world.replies['POST /api/runs/r1/stop'] = () => { world.runs = [live('r1', { meta: { stopRung: 'SIGINT' } })]; return world.runs[0]; };
  await press(act('stop'));
  assert.deepEqual(acts(), ['Stopping…', 'Stop now']);
  assert.equal($('.ph .acts button').disabled, true);
  assert.equal(fact('Status'), 'Stopping…');
  assert.notEqual(document.activeElement, document.body, 'the focus is not lost with the button');

  await press(act('kill'));
  assert.equal(wrote().length, 1, 'the first tap only asks');
  assert.deepEqual(acts(), ['Stopping…', 'Stop now, lose this step']);
  assert.equal(document.activeElement, act('kill'));
  world.replies['POST /api/runs/r1/kill'] = () => { world.runs = [run('r1', { status: 'killed' })]; return world.runs[0]; };
  await press(act('kill'));
  assert.deepEqual(wrote().map((c) => c.name), ['POST /api/runs/r1/stop', 'POST /api/runs/r1/kill']);
  assert.equal(fact('Status'), 'Stopped at once');
});

test('the first tap on Stop now does not count for another run', async (t) => {
  const { go, wrote } = await open(t, [live('r1'), live('r2')], { hash: '#runs/r1' });
  await press(act('kill'));
  await go('#runs/r2');
  assert.deepEqual(acts(), ['Stop after this step', 'Stop now']);
  await go('#runs/r1');
  assert.deepEqual(acts(), ['Stop after this step', 'Stop now']);
  assert.deepEqual(wrote(), []);
});

test('a waiting run can be cancelled; a refusal is said and the button comes back', async (t) => {
  const queued = run('r1', { status: 'queued', startedAt: null, finishedAt: null });
  const { world, wrote } = await open(t, [queued], { hash: '#runs/r1', replies: { 'POST /api/runs/r1/stop': fail(409, undefined, 'run is not active') } });
  assert.deepEqual(acts(), ['Cancel']);
  await press(act('cancel'));
  assert.equal(words('#toast'), 'run is not active');
  assert.equal(act('cancel').disabled, false);
  assert.equal(document.activeElement, act('cancel'), 'and so does the focus');
  const wait = later();
  world.replies['POST /api/runs/r1/stop'] = wait.reply;
  await press(act('cancel'));
  assert.equal($('.ph .acts button').disabled, true, 'off while it waits');
  assert.equal($('.ph .acts button').hasAttribute('data-mutating'), false, 'or the sweep in main.js switches it on');
  wait.go({});
  await settle();
  assert.equal(wrote().length, 2);
});

test('Resume in Terminal only for a run with a session, and never for a triage run', async (t) => {
  const meta = { sessionId: 's1' };
  const { go, wrote, world } = await open(t, [
    run('r1', { jobId: 'j2', meta }), run('r2', { jobId: 'j2' }), run('r3', { meta }), run('r4', { jobId: 'jt', meta, trigger: 'triage' }),
    live('r5', { jobId: 'j2', meta }), live('r6', { jobId: 'jt', meta, trigger: 'triage' }),
  ],{ hash: '#runs/r1' });
  const has = () => acts().includes('Resume in Terminal');
  assert.equal(has(), true);
  world.replies['POST /api/runs/r1/actions/resume'] = { ok: true };
  act('ext').click();
  await press(act('ext'));
  assert.deepEqual(wrote().map((c) => c.name), ['POST /api/runs/r1/actions/resume'], 'a double click opens one window');
  assert.equal(words('#toast'), 'Opened in Terminal.');
  for (const [id, want] of [['r2', false], ['r3', false], ['r4', false], ['r5', true], ['r6', false]]) {
    await go(`#runs/${id}`);
    assert.equal(has(), want, id);
  }
  await go('#runs/r4');
  assert.deepEqual(acts(), [], 'LaunchBox starts these itself');
});

test('Run again opens the new run; a start that was refused says why', async (t) => {
  const { world, wrote } = await open(t, [run('r1', { status: 'fail', exitCode: 1 })], { hash: '#runs/r1' });
  world.replies['POST /api/jobs/j1/run'] = { id: 'r9', status: 'skipped', meta: { skipReason: 'paused (hold)' } };
  await press(act('again'));
  assert.equal(words('#toast'), 'It did not start: paused (hold)');
  assert.equal(location.hash, '#runs/r1');
  world.replies['POST /api/jobs/j1/run'] = () => { world.runs = [live('r2'), ...world.runs]; return world.runs[0]; };
  await press(act('again'));
  assert.equal(location.hash, '#runs/r2');
  assert.equal(fact('Status'), 'Running');
  assert.deepEqual(wrote().map((c) => c.body), [{ runId: 'r1' }, { runId: 'r1' }]);
});

test('a bead runs again only from its newest run, when that gave the bead back', async (t) => {
  const back = { beadOutcome: 'handed-back' };
  const { go, world } = await open(t, [bead('b2', { ...back, createdAt: at(0, 0, 1) }), bead('b1', back)], { hash: '#runs/b2' });
  assert.deepEqual(acts(), ['Run again']);
  await go('#runs/b1');
  assert.deepEqual(acts(), []);
  world.runs = [bead('b3')];
  await go('#runs/b3');
  assert.deepEqual(acts(), [], 'a finished bead does not run again');
});

test('leaving while an action waits does not pull the owner back', async (t) => {
  const wait = later();
  const { go } = await open(t, [run('r1'), run('r2', { jobId: 'j2' })], { hash: '#runs/r1', replies: { 'POST /api/jobs/j1/run': wait.reply } });
  await press(act('again'));
  await go('#runs/r2');
  wait.go(live('r9'));
  await settle();
  assert.equal(location.hash, '#runs/r2');
});

// ------------------------------------------------------------ a narrow window

test('narrow: the list or the run, with a way back and the focus on it', async (t) => {
  await open(t, [run('r1'), run('r2', { jobId: 'j2' })], { narrow: true });
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, true]);
  await press(item('Docs tidy'));
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [true, false]);
  const back = $('.pane [data-act="back"]');
  assert.equal(text(back), 'All runs');
  assert.equal(document.activeElement, back);
  await press(back);
  assert.equal(location.hash, '#runs');
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, true]);
  assert.equal(document.activeElement, item('Docs tidy'));
});

test('wide: both, and no way back is needed', async (t) => {
  await open(t, [run('r1')], { hash: '#runs/r1' });
  assert.deepEqual([$('.list').hidden, $('.pane').hidden], [false, false]);
  assert.equal($('[data-act="back"]'), null);
});
