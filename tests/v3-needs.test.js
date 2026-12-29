// The list of things that need you, on the Today page of /v3 (claude-scheduler-6ei.10):
// each kind of row and its actions, every refusal, and what a poll must leave alone.
// The items have the shapes of needsList() in lib/today.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { diffLines, nextKey, rebaseCommand, refusal, rowOf } from '../public/v3/pages/needs-logic.js';

const PAGE = '<!doctype html><html data-theme="light"><body><aside id="side"></aside><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
const copied = [];
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (s) => { copied.push(s); } } } });
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
const timers = new Map();

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const words = (s) => $(s).textContent.replace(/\s+/g, ' ').trim();

// ------------------------------------------------------------ the items
const AT = new Date(Date.now() - 3 * 3_600_000).toISOString();
const branch = (kind, n, o = {}) => ({
  kind, projectId: 'p1', projectName: 'tidepool', branch: `scheduler/tidepool--td-${n}`, beadId: `td-${n}`, title: `Branch ${n}`,
  ahead: 1, behind: 0, shortstat: '3 files changed, 31 insertions(+), 12 deletions(-)', tipSha: `aaa${n}`, tipSubject: 's',
  snapshotTip: false, triage: null, gates: 'passed', gatesError: null, at: AT, ...o,
});
const bead = (kind, n, o = {}) => ({
  kind, projectId: 'p1', projectName: 'tidepool', beadId: `td-${n}`, title: `Bead ${n}`, runId: `run-${n}`, at: AT,
  status: 'ok', reason: 'Which of the two do you want?', capped: false, until: null, willRetry: kind === 'handed-back', ...o,
});
const job = (kind, o = {}) => ({
  kind, jobId: 'j1', runId: 'run-j1', title: 'Dev server probe', projectName: 'tidepool', exitCode: 2, timeoutMin: 60, at: AT, ...o,
});
const TRIAGE = {
  state: 'done', outcome: 'waiting', vote: 'quick', waitsForOk: true,
  reasons: ['It changes how scenes are saved'], failedRules: [{ n: 4, reason: '14 files, over your limit of 10' }],
};
const PROJECT = { kind: 'project-error', projectId: 'p3', projectName: 'kite-index', title: 'kite-index', error: '"timeoutMin" must be a number', at: null };
const READY = 'branch:p1:scheduler/tidepool--td-1';

const todayOf = (items, o = {}) => ({
  asOf: AT, since: { from: null, counts: { finished: 0, failed: 0, handedBack: 0, notRun: 0 }, groups: [] },
  next: { fires: [], readyBeads: 0, startsWhenRoom: 0, blockedBy: null }, needs: { count: items.length, items }, errors: [], ...o,
});
const OVERVIEW = {
  headroom: { available: false, windows: [], guard: {} }, next24h: { fires: [], beyond: [], disabledNeverFireCount: 1 },
  running: { runs: [] }, automation: { projects: [{ id: 'p1' }] }, spend: { last7: { pct: 0, byProject: [] } },
};
const fail = (status, code, more = {}) => ({ status, body: { code, error: `server says ${code}`, ...more } });

// ------------------------------------------------------------ the page
let copies = 0;
/** `replies`: "METHOD path" -> a body, a fail(), a function, or a promise from one. */
async function open(t, items, replies = {}) {
  const world = { items, today: {}, replies, down: false };
  const calls = [];
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  globalThis.fetch = async (path, init) => {
    const name = `${init.method} ${path}`;
    calls.push({ name, body: init.body && JSON.parse(init.body) });
    if (world.down) throw new TypeError('refused');
    let out = name in world.replies ? world.replies[name] : {
      'GET /api/v2/today': todayOf(world.items, world.today), 'GET /api/v2/overview': OVERVIEW, 'POST /api/v2/visits': {},
    }[name];
    assert.ok(out, `the page asked for ${name}`);
    if (typeof out === 'function') out = await out();
    const status = out.body ? out.status : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(out.body ?? out) };
  };
  history.replaceState(null, '', '/v3');
  $('#toast').innerHTML = '';
  const { default: today } = await import(`../public/v3/pages/today.js?needs=${++copies}`);
  let stop = today({}, $('#page'));
  t.after(() => { stop(); timers.clear(); Object.assign(globalThis, real); });
  await settle();
  return {
    calls, world,
    wrote: () => calls.filter((c) => !/^GET |\/visits$/.test(c.name)),
    poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); },
    again: async () => { stop(); $('#page').innerHTML = ''; stop = today({}, $('#page')); await settle(); },
  };
}

const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => p, go }; };
const act = (name) => $(`.need.open [data-act="${name}"]`);
const tap = async (name) => { act(name).click(); await settle(); };
const offered = () => $$('.need.open .acts > *').map((n) => n.textContent);
const openKey = () => $('.need.open')?.dataset.key ?? null;
const head = (key) => $$('.nh').find((n) => n.dataset.v === key);
const type = (text) => {
  const box = $('.need.open textarea');
  box.value = text;
  box.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  return box;
};
const press = (node, key) => node.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
const B = '/api/v2/projects/p1/branches/tidepool--td-1';
const MERGE = `POST ${B}/merge`;
const DISCARD = `DELETE ${B}`;
const DIFF = `GET ${B}/diff`;
const bd = (what, n = 1) => `POST /api/v2/projects/p1/beads/td-${n}/${what}`;

// ------------------------------------------------------------ a poll

test('a poll keeps the typed answer and the focus', async (t) => {
  const { world, poll } = await open(t, [bead('waits-for-you', 1), bead('handed-back', 2)]);
  const box = type('The second one');
  box.focus();
  box.setSelectionRange(4, 10);
  await poll();
  assert.equal($('.need.open textarea'), box, 'the same answer draws nothing');

  world.items = [bead('waits-for-you', 7), bead('waits-for-you', 1, { title: 'A new title' }), bead('handed-back', 2)];
  await poll();
  const now = $('.need.open textarea');
  assert.equal(openKey(), 'bead:p1:td-1', 'the open row stays open, though another one came first');
  assert.equal($$('.need').length, 3);
  assert.equal(now.value, 'The second one');
  assert.equal(document.activeElement, now);
  assert.deepEqual([now.selectionStart, now.selectionEnd], [4, 10]);
});

test('a typed answer stays with its bead: another row, another page', async (t) => {
  const { again } = await open(t, [bead('waits-for-you', 1), bead('handed-back', 2)]);
  type('For bead 1');
  head('bead:p1:td-2').click();
  assert.equal($('.need.open textarea').value, '');
  await again();
  head('bead:p1:td-1').click();
  assert.equal($('.need.open textarea').value, 'For bead 1');
});

test('a poll that takes the open row away opens the next one, and the focus is never put in its answer box', async (t) => {
  const { world, poll } = await open(t, [bead('waits-for-you', 1), bead('waits-for-you', 2), bead('waits-for-you', 3)]);
  head('bead:p1:td-2').click();
  type('For bead 2').focus();
  world.items = [bead('waits-for-you', 1), bead('waits-for-you', 3)];
  await poll();
  assert.equal(openKey(), 'bead:p1:td-3');
  assert.equal($('.need.open textarea').value, '');
  assert.equal(document.activeElement, head('bead:p1:td-3'));
});

// ------------------------------------------------------------ each kind

const LOOK = ['See changes', 'Open the log', 'Discard'];
const ASK = ['Run again', 'Open the log', 'Hold for a week'];
const JOB = ['Run again', 'Open the log', 'Dismiss'];
const KINDS = [
  [branch('ready-to-merge', 1), 'Ready to merge', ['Merge into main', ...LOOK], /td-1 in tidepool\. 3 files.*Checks passed\+31 -12/],
  [branch('look-closer', 1, { triage: TRIAGE }), 'Look closer', ['See changes', 'Merge into main', 'Open the log', 'Discard'],
    /It changes how scenes are saved Rule 4: 14 files, over your limit of 10.*Waits for your OK/],
  [branch('behind-main', 1, { behind: 3 }), 'Behind main', ['Copy the command', 'Open the log', 'Discard'], /main has 3 newer commits\./],
  [branch('checks-failed', 1, { gates: 'failed' }), 'Checks failed', LOOK, /checks failed on this branch/],
  [branch('no-checks', 1, { gates: 'none' }), 'Not checked', LOOK, /This project has no checks/],
  [branch('no-checks', 1, { gates: null }), 'Not checked', LOOK, /did not say if the checks passed/],
  [branch('no-checks', 1, { gates: null, gatesError: 'locked' }), 'Not checked', LOOK, /could not read if the checks passed/],
  [branch('unfinished', 1, { snapshotTip: true, gates: null }), 'Unfinished', LOOK, /saved the unfinished work/],
  [bead('handed-back', 1), 'Handed back', ASK, /LaunchBox will try it again by itself.*Which of the two do you want\?/],
  [bead('waits-for-you', 1), 'Waits for you', ASK, /LaunchBox waits for your answer/],
  [bead('waits-for-you', 1, { capped: true }), 'Waits for you', ASK, /LaunchBox stopped trying/],
  [bead('stuck', 1), 'Stuck', ['Make it ready again'], /LaunchBox will not try it again/],
  [job('failed'), 'Failed', JOB, /tidepool, \w+ \d\d:\d\d\. It ended with code 2/],
  [job('timed-out'), 'Timed out', JOB, /It ran for 60 minutes, its limit/],
  [PROJECT, 'Project error', ['Open the project'], /kite-index has stopped.*"timeoutMin" must be a number/],
];

for (const [item, label, actions, text] of KINDS) {
  test(`row: ${label} (${item.capped ? 'capped' : item.gatesError ?? item.gates ?? item.kind}) has exactly its actions`, async (t) => {
    await open(t, [item]);
    assert.equal(words('.need .kind'), label);
    assert.deepEqual(offered(), actions);
    assert.match(words('.need.open'), text);
    assert.equal($$('.need.open textarea').length, actions === ASK ? 1 : 0);
    assert.ok($$('.need.open .btn.pri').length <= 1, 'one primary button');
    for (const n of $$('.need.open [data-act]')) {
      const writes = ['merge', 'discard', 'again', 'hold', 'release', 'dismiss'].includes(n.dataset.act);
      assert.equal(n.hasAttribute('data-mutating'), writes, n.dataset.act);
    }
  });
}

test('one row is open at a time; the keyboard opens and closes it', async (t) => {
  await open(t, [branch('ready-to-merge', 1), bead('handed-back', 2)]);
  assert.equal(openKey(), READY, 'the first one');
  const second = head('bead:p1:td-2');
  assert.deepEqual([second.tagName, second.type], ['BUTTON', 'button'], 'Enter and Space are a click');
  second.focus();
  second.click();
  assert.deepEqual($$('.need.open').map((n) => n.dataset.key), ['bead:p1:td-2']);
  assert.equal(document.activeElement.getAttribute('aria-expanded'), 'true');
  $('.need.open textarea').focus();
  press(document.activeElement, 'Escape');
  assert.equal(openKey(), null);
  assert.equal(document.activeElement, head('bead:p1:td-2'));
});

test('a row the reader closed stays closed', async (t) => {
  const { world, poll } = await open(t, [bead('handed-back', 1)]);
  head('bead:p1:td-1').click();
  world.items = [bead('handed-back', 1), bead('handed-back', 2)];
  await poll();
  assert.equal(openKey(), null);
});

test('nothing left says so, but not while something is counted and not listed', async (t) => {
  const { world, poll } = await open(t, []);
  assert.match(words('#needs'), /^You are done here ?Come back when you want to\.$/);
  world.today = { needs: { count: 2, items: [] } };
  await poll();
  assert.equal(words('#needs'), '');
});

// ------------------------------------------------------------ merge

test('merge: it says it waits for Touch ID, asks once, and then the other branches are behind', async (t) => {
  const touch = later();
  const { world, wrote, poll } = await open(t, [branch('ready-to-merge', 1), branch('ready-to-merge', 2)], { [MERGE]: touch.reply });
  act('merge').focus();
  await tap('merge');
  const waits = $('.need.open .btn.wait');
  assert.equal(waits.textContent, 'Waiting for Touch ID…');
  assert.equal(waits.disabled, true);
  assert.equal(waits.hasAttribute('data-mutating'), false, 'the sweep of main.js would switch it on again');
  waits.click();
  await poll();
  assert.equal(words('.need.open .btn.wait'), 'Waiting for Touch ID…', 'a poll does not end the wait');
  assert.equal(wrote().length, 1);

  world.items = [branch('behind-main', 2, { behind: 1 })];
  touch.go({ ok: true, sha: 'abc' });
  await settle();
  assert.equal(words('#toast'), 'Merged td-1 into main.');
  assert.equal(words('.need .kind'), 'Behind main');
  assert.equal(words('h1'), 'One thing needs you');
  assert.equal(document.activeElement, head('branch:p1:scheduler/tidepool--td-2'));
  assert.equal(wrote().length, 1);
});

test('merge: a list that was asked for before the merge does not bring the row back', async (t) => {
  const { world, poll } = await open(t, [branch('ready-to-merge', 1)], { [MERGE]: { ok: true } });
  const old = later();
  world.replies['GET /api/v2/today'] = old.reply;
  await poll();
  world.items = [];
  await tap('merge');
  assert.equal($$('.need').length, 0, 'the row goes at once');
  assert.equal(words('h1'), 'Nothing needs you');
  delete world.replies['GET /api/v2/today'];
  old.go(todayOf([branch('ready-to-merge', 1)]));
  await settle();
  assert.equal($$('.need').length, 0);
});

const REFUSED = [
  ['dirty', 409, {}, /^Nothing was merged\. .*unsaved changes/],
  ['not-ff', 409, {}, /^Nothing was merged\. main moved/],
  ['sensitive-paths', 409, { paths: ['package.json', '.husky/pre-commit'] }, /^Nothing was merged\. .*run code on this Mac: package\.json, \.husky\/pre-commit\./],
  ['leak-check', 409, { error: 'leak-check refused scheduler/x: a private name in README' }, /^Nothing was merged\. The leak check stopped it: a private name in README$/],
  ['ref-tampered', 409, {}, /^Nothing was merged\. A run moved protected/],
  ['guard-files', 409, {}, /^Nothing was merged\. .*LaunchBox’s own limits/],
  ['approval_denied', 403, {}, /^Touch ID was cancelled\. Nothing was merged\.$/],
  ['approval_timeout', 409, {}, /^Touch ID got no answer\. Nothing was merged\.$/],
  ['approval_busy', 409, {}, /^Nothing was merged\. Another approval is already waiting\./],
  ['git-broke', 502, {}, /^Nothing was merged\. server says git-broke$/],
];

test('every refusal has its own sentence', () => {
  const all = REFUSED.map(([code, , more]) => refusal('merge', { code, data: { error: 'x', ...more } }));
  assert.equal(new Set(all).size, all.length);
});

for (const [code, status, more, text] of REFUSED) {
  test(`merge refused: ${code} is said in the row, and the row stays`, async (t) => {
    const { wrote, poll } = await open(t, [branch('ready-to-merge', 1)], { [MERGE]: fail(status, code, more) });
    act('merge').focus();
    await tap('merge');
    assert.match(words('.need.open .why'), text);
    assert.deepEqual(offered(), ['Merge into main', ...LOOK]);
    assert.equal(document.activeElement, act('merge'));
    await poll();
    assert.match(words('.need.open .why'), text, 'a poll keeps it');
    assert.equal(wrote().length, 1, 'nothing is sent again by itself');
  });
}

test('merge: no answer from LaunchBox does not claim that nothing was merged', async (t) => {
  const { world, wrote } = await open(t, [branch('ready-to-merge', 1)]);
  world.down = true;
  await tap('merge');
  assert.match(words('.need.open .why'), /not known if this was done/);
  assert.equal(wrote().length, 1);
});

test('a refusal is about one tip: a new one clears it', async (t) => {
  const { world, poll } = await open(t, [branch('ready-to-merge', 1)], { [MERGE]: fail(409, 'dirty') });
  await tap('merge');
  assert.ok($('.why'));
  world.items = [branch('ready-to-merge', 1, { tipSha: 'bbb' })];
  await poll();
  assert.equal($('.why'), null);
});

// ------------------------------------------------------------ discard, changes, command, log

test('discard needs two taps, and another row takes the first one back', async (t) => {
  const { world, wrote } = await open(t, [branch('ready-to-merge', 1), bead('handed-back', 2)], { [DISCARD]: { ok: true } });
  await tap('discard');
  assert.equal(act('discard').textContent, 'Discard this branch');
  assert.equal(wrote().length, 0);
  head('bead:p1:td-2').click();
  head(READY).click();
  assert.equal(act('discard').textContent, 'Discard');
  await tap('discard');
  world.items = [bead('handed-back', 2)];
  await tap('discard');
  assert.deepEqual(wrote(), [{ name: DISCARD, body: { force: true } }]);
  assert.equal(openKey(), 'bead:p1:td-2');
});

test('see changes: text with colours, never markup; a cut is said; a new tip closes it', async (t) => {
  const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n--- old\n+<img src=x onerror=alert(1)>\n same\n';
  const { world, poll } = await open(t, [branch('look-closer', 1, { triage: TRIAGE })], { [DIFF]: { files: [], patch, truncated: true } });
  assert.equal(words('.need.open .btn.pri'), 'See changes');
  await tap('diff');
  assert.equal($('pre.diff').textContent, patch.trimEnd());
  assert.equal($$('pre.diff img').length, 0);
  assert.deepEqual($$('pre.diff .d').map((n) => n.textContent), ['--- old']);
  assert.deepEqual($$('pre.diff .a').map((n) => n.textContent), ['+<img src=x onerror=alert(1)>']);
  assert.match(words('.need.open'), /cut after 7 lines/);
  assert.equal(words('.need.open .btn.pri'), 'Merge into main', 'after a look the merge is the main thing');
  await poll();
  assert.ok($('pre.diff'));
  world.items = [branch('look-closer', 1, { triage: TRIAGE, tipSha: 'bbb' })];
  await poll();
  assert.equal($('pre.diff'), null, 'these are not the changes that were read');
});

test('see changes: cut after 3000 lines, and a failure says why', async (t) => {
  const { world } = await open(t, [branch('ready-to-merge', 1)], { [DIFF]: fail(502, 'timeout') });
  await tap('diff');
  assert.equal(words('.need.open .why'), 'The changes could not be read. server says timeout');
  world.replies[DIFF] = { files: [], patch: 'x\n'.repeat(3000), truncated: true };
  await tap('diff');
  assert.match(words('.need.open'), /cut after 3000 lines/);
  await tap('diff');
  assert.equal($('pre.diff'), null);
});

test('behind main: the command is copied, and a name cannot add one', async (t) => {
  await open(t, [branch('behind-main', 1, { behind: 1 })]);
  await tap('copy');
  assert.equal(copied.at(-1), 'git rebase main scheduler/tidepool--td-1');
  assert.equal(rebaseCommand("scheduler/a;rm'x"), "git rebase main 'scheduler/a;rm'\\''x'");
});

test('open the log: the newest run of the bead that ran; a row that knows its run is a link', async (t) => {
  const { world, wrote } = await open(t, [branch('ready-to-merge', 1), bead('handed-back', 2)], {
    'GET /api/jobs': { jobs: [
      { id: 'other', params: { _projectId: 'p2', _beadId: 'td-1' } }, { id: 'j 1', params: { _projectId: 'p1', _beadId: 'td-1' } },
    ] },
    'GET /api/runs?job=j%201': { runs: [
      { id: 'r3', status: 'skipped', createdAt: '3' }, { id: 'r2', status: 'ok', createdAt: '2' }, { id: 'r1', status: 'ok', createdAt: '1' },
    ] },
  });
  await tap('log');
  assert.equal(location.hash, '#runs/r2');
  world.replies['GET /api/jobs'] = { jobs: [] };
  await tap('log');
  assert.equal(words('#toast'), 'Its log is older than LaunchBox keeps.');
  head('bead:p1:td-2').click();
  assert.equal($('.need.open a').getAttribute('href'), '#runs/run-2');
  assert.equal(wrote().length, 0);
});

// ------------------------------------------------------------ beads and jobs

test('run again: with an answer, without one, and with one that is only spaces', async (t) => {
  const { world, wrote } = await open(t, [bead('handed-back', 1), bead('handed-back', 2)], {
    [bd('answer')]: { ok: true, noted: true }, [bd('retry', 2)]: { ok: true },
  });
  type(' The second one ');
  world.items = [bead('handed-back', 2)];
  await tap('again');
  assert.equal(words('#toast'), 'td-1 runs again with your answer.');
  type('   ');
  world.items = [];
  await tap('again');
  assert.deepEqual(wrote(), [
    { name: bd('answer'), body: { runId: 'run-1', text: 'The second one' } }, { name: bd('retry', 2), body: { runId: 'run-2' } },
  ]);
  assert.match(words('#needs'), /^You are done here/);
  assert.equal(document.activeElement, $('.clear'), 'the last one is gone');
});

test('run again: a refusal keeps the answer, unless it is on the bead already', async (t) => {
  const { world, wrote } = await open(t, [bead('handed-back', 1)], { [bd('answer')]: fail(409, 'changed'), [bd('retry')]: { ok: true } });
  type('The second one');
  await tap('again');
  assert.match(words('.need.open .why'), /^This bead ran again since you saw it/);
  assert.equal($('.need.open textarea').value, 'The second one');

  world.replies[bd('answer')] = fail(409, 'paused', { noted: true });
  await tap('again');
  assert.equal(words('.need.open .why'), 'Your answer is saved on the bead, but it did not start. LaunchBox is paused. Resume it first.');
  assert.equal($('.need.open textarea').value, '');
  await tap('again');
  assert.equal(wrote().at(-1).name, bd('retry'), 'the answer is not added twice');
});

test('a branch that changes these pages says so in its row, before Claude’s own reasons', async (t) => {
  await open(t, [branch('look-closer', 1, { live: ['lib/a.js', 'public/v3/<b>.js', 'server.js', 'start.mjs'] })]);
  assert.match(words('.need.open .quote'), /^This branch changes the pages you see here: lib\/a\.js, public\/v3\/<b>\.js, server\.js and 1 more\. It could mislead you, so read it\. It is live only after you restart LaunchBox and approve it there\.$/);
  assert.equal(offered()[0], 'See changes');
});

test('a start that is refused is said in whole sentences, also in the words of the server', () => {
  const said = (code, error, more) => refusal('again', { code, data: { error, ...more } });
  assert.equal(said('at-limit', "at this project's limit of 1 run at once — 2 ready bead(s) wait for the next poll", { noted: true }),
    'Your answer is saved on the bead, but it did not start. This project already has as many runs as it may. Try again when one ends.');
  assert.equal(said('guard', 'the week is at 96%, your reserve starts at 95%'), 'The week is at 96%, your reserve starts at 95%.');
  assert.equal(said('guard', 'Not approved yet.'), 'Not approved yet.');
});

test('hold, release and dismiss', async (t) => {
  const { world, wrote } = await open(t, [bead('handed-back', 1), bead('stuck', 2), job('failed')], {
    [bd('hold')]: { ok: true, until: '2026-12-31T08:00:00.000Z' }, [bd('release', 2)]: { ok: true },
    'POST /api/v2/runs/run-j1/dismiss': { ok: true },
  });
  world.items = [bead('stuck', 2), job('failed')];
  await tap('hold');
  assert.match(words('#toast'), /^td-1 is held until /);
  world.items = [job('failed')];
  await tap('release');
  assert.equal(words('#toast'), 'td-2 is ready again.');
  world.items = [];
  await tap('dismiss');
  assert.deepEqual(wrote().map((c) => [c.name, c.body]), [
    [bd('hold'), undefined], [bd('release', 2), { runId: 'run-2' }], ['POST /api/v2/runs/run-j1/dismiss', undefined],
  ]);
});

test('a job: a start that was refused keeps the row; one that began takes the failure away', async (t) => {
  const run = 'POST /api/jobs/j1/run';
  const { world, wrote } = await open(t, [job('failed')], {
    [run]: { id: 'r9', status: 'skipped', meta: { skipReason: 'headroom is under your reserve' } }, 'POST /api/v2/runs/run-j1/dismiss': { ok: true },
  });
  await tap('again');
  assert.equal(words('.need.open .why'), 'It did not start: headroom is under your reserve.');
  world.replies[run] = { id: 'r9', status: 'running' };
  world.items = [];
  await tap('again');
  assert.equal(words('#toast'), 'Dev server probe runs again.');
  assert.deepEqual(wrote().map((c) => c.name), [run, run, 'POST /api/v2/runs/run-j1/dismiss']);
});

test('what the server says is text, never markup', async (t) => {
  const bad = '<img src=x onerror=alert(1)>"';
  const items = [
    branch('look-closer', bad, { title: bad, projectName: bad, triage: { ...TRIAGE, reasons: [bad], failedRules: [{ n: 1, reason: bad }] }, handedBack: { runId: bad, reason: bad } }),
    bead('waits-for-you', bad, { title: bad, reason: bad, runId: bad }), { ...PROJECT, projectId: bad, title: bad, error: bad }, job('failed', { title: bad, runId: bad }),
  ];
  const { world } = await open(t, items);
  for (const item of items) {
    world.items = [item];
    for (const fn of [...timers.values()]) fn();
    await settle();
    assert.ok(openKey(), item.kind);
    assert.ok(words('.need.open').includes(bad), item.kind);
    assert.equal($$('#needs img').length, 0, item.kind);
  }
});

// ------------------------------------------------------------ the rules

test('the next row is the one after, then the one before', () => {
  assert.equal(nextKey(['a', 'b', 'c'], 'b', ['a', 'c']), 'c');
  assert.equal(nextKey(['a', 'b', 'c'], 'c', ['a', 'b']), 'b');
  assert.equal(nextKey(['a'], 'a', []), null);
  assert.equal(nextKey(['a'], 'x', ['b']), 'b');
});

test('a kind this page does not know is shown without actions', () => {
  const row = rowOf({ kind: 'new-kind', projectId: 'p', title: 'T' }, Date.now());
  assert.deepEqual([row.title, row.actions], ['T', []]);
  assert.deepEqual(diffLines(''), []);
});
