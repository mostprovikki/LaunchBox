// tests/frontend-v2-triage.test.js — merge triage, phase 1 (shadow): the pure
// wording, and the collapsed "Merge triage" section on the Project page.
// Harness shape: tests/frontend-v2-project.test.js (jsdom + a fetch stub).
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { modeLabel, outcomeLabel, ruleLine, agreement, agreementLabel, reasonLines } from '../public/v2/pages/triage-logic.js';

let pollTick = null;
globalThis.setInterval = (fn) => { pollTick = fn; return {}; };
globalThis.clearInterval = () => {};

const TRIAGE = {
  projectId: 'p1', mode: 'off', onSince: null, shadowResults: 3, shadowNeeded: 10, liveAllowed: false,
  alwaysReview: ['db/**'], maxFiles: null, maxLines: null, model: null, defaults: { maxFiles: 15, maxLines: 300 },
};
const PROJECT = {
  id: 'p1', name: 'webapp-billing', path: '/work/webapp-billing', state: 'active',
  config: {}, configErrors: [], reasons: [], warnings: [], busyStreak: 0,
  ready: { count: 0, at: '2026-08-01T09:40:31Z' }, leases: { held: 0 }, lastPollAt: null, createdAt: '2026-07-29T10:00:00Z',
};

function mountDom() {
  const dom = new JSDOM('<!doctype html><body><main><div id="v2-page"></div></main></body>',
    { url: 'http://localhost/v2/#project?id=p1', pretendToBeVisual: true });
  Object.assign(global, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, location: dom.window.location, history: dom.window.history,
  });
}

// `triage` is what GET answers; `put` maps a request to the body the server answers.
function mockFetch({ triage = TRIAGE, triageStatus = 200, put = {} } = {}) {
  const calls = [];
  const json = (body, status = 200) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
  global.fetch = async (path, opts = {}) => {
    const method = opts.method ?? 'GET';
    calls.push({ path, method, body: opts.body ? JSON.parse(opts.body) : null });
    const key = `${method} ${path}`;
    if (key === 'GET /api/projects') return json({ projects: [PROJECT], bd: {}, roots: [], pollSec: 60 });
    if (key === 'GET /api/projects/p1/ready') return json({ autoLabel: null, busy: false, reasons: [], beads: [] });
    if (key === 'GET /api/jobs') return json({ jobs: [] });
    if (key === 'GET /api/runs?limit=200') return json({ runs: [] });
    if (key === 'GET /api/bursts') return json({ active: null });
    if (key === 'GET /api/pause') return json({ mode: 'off' });
    if (key === 'GET /api/v2/projects/p1/branches') return json({ branches: [] });
    if (key === 'GET /api/v2/projects/p1/triage') return json(triageStatus === 200 ? triage : { error: 'boom' }, triageStatus);
    if (put[key]) return json(put[key]);
    return json({ error: `no mock for ${key}` }, 404);
  };
  return calls;
}

const settle = () => new Promise((r) => setTimeout(r, 0));
let seq = 0;
async function mount(over) {
  mountDom();
  const calls = mockFetch(over);
  const mod = await import(`../public/v2/pages/project.js?triage=${++seq}`);
  mod.default(new URLSearchParams('id=p1'));
  for (let i = 0; i < 8; i += 1) await settle();
  return calls;
}
const section = () => document.querySelector('[data-triage]');
const modeBtn = (label) => [...section().querySelectorAll('button')].find((b) => b.textContent === label);

test('outcomeLabel reads each outcome in plain words', () => {
  assert.equal(outcomeLabel({ state: 'triaging' }), 'Triage in progress');
  assert.equal(outcomeLabel({ outcome: 'shadow', vote: 'auto' }), 'Shadow: would have auto-merged');
  assert.equal(outcomeLabel({ outcome: 'shadow', vote: 'quick' }), 'Shadow: would have asked for your OK');
  assert.equal(outcomeLabel({ outcome: 'shadow', vote: 'full' }), 'Shadow: would have sent it to review');
  assert.equal(outcomeLabel({ outcome: 'waiting', vote: 'quick' }), 'Waits for your OK');
  assert.equal(outcomeLabel({ outcome: 'review', vote: 'full' }), 'Needs a full review');
  assert.equal(outcomeLabel({ outcome: 'auto-merged' }), 'Merged automatically');
  assert.equal(outcomeLabel({ outcome: 'zzz' }), 'Triage: unknown');
  assert.equal(modeLabel('shadow'), 'shadow (votes only)');
  assert.equal(modeLabel('off'), 'off');
  assert.equal(ruleLine({ n: 3, reason: 'touches db/' }), 'Rule 3: touches db/');
  assert.equal(ruleLine({ n: 4 }), 'Rule 4 failed');
});

test('agreement compares a vote with what the owner did', () => {
  assert.equal(agreement('auto', 'merged'), 'agrees');
  assert.equal(agreement('quick', 'auto-merged'), 'agrees');
  assert.equal(agreement('auto', 'discarded'), 'differs');
  assert.equal(agreement('quick', 'waiting'), 'open');
  assert.equal(agreement('full', 'discarded'), 'agrees');
  assert.equal(agreement('full', 'merged'), 'open');
  assert.equal(agreement('full', 'waiting'), 'open');
});

test('the project section offers Off and Shadow only', async () => {
  await mount();
  assert.ok(section(), 'the section exists');
  assert.equal(section().querySelector('summary').textContent, 'Merge triage · off');
  assert.deepEqual([...section().querySelectorAll('.triage-mode button')].map((b) => b.textContent), ['Off', 'Shadow (votes only)']);
  assert.match(section().textContent, /3 of 10 shadow votes so far\. Votes are recorded; nothing merges\./);
  assert.ok(!/live/i.test(section().textContent), 'no live option, no mention of live');
  assert.equal(modeBtn('Off').getAttribute('aria-pressed'), 'true');
  assert.ok(modeBtn('Shadow (votes only)').hasAttribute('data-mutating'));
  const names = [...section().querySelectorAll('label')].map((l) => l.firstChild.textContent.trim());
  assert.deepEqual(names, ['Always review', 'Max files', 'Max lines', 'Reviewer model']);
});

test('the always-review hint explains names, paths, wildcards and letter case', async () => {
  await mount();
  const hint = [...section().querySelectorAll('*')].find((n) => n.children.length === 0 && n.textContent.startsWith('One pattern per line.'));
  assert.ok(hint, 'a hint sits in the form');
  assert.equal(hint.textContent, 'One pattern per line. A name without a slash matches that file or folder anywhere (db, approval.js). A path is matched from the repo root (lib/auth). * stays inside one folder, ** crosses folders. Everything under a match is covered. Letter case is ignored.');
  assert.equal(hint.closest('label').firstChild.textContent.trim(), 'Always review');
});

test('the project section sends the mode and shows the served value, not the clicked one', async () => {
  // The server answers "off" to a click on Shadow (a refusal that still returned 200,
  // or a race): the page must show what the server said.
  const calls = await mount({ put: { 'PUT /api/v2/projects/p1/triage': { ...TRIAGE, mode: 'off' } } });
  modeBtn('Shadow (votes only)').click();
  for (let i = 0; i < 6; i += 1) await settle();
  const put = calls.find((c) => c.method === 'PUT');
  assert.equal(put.path, '/api/v2/projects/p1/triage');
  assert.deepEqual(put.body, { mode: 'shadow' });
  assert.equal(modeBtn('Off').getAttribute('aria-pressed'), 'true');
  assert.equal(modeBtn('Shadow (votes only)').getAttribute('aria-pressed'), 'false');
  assert.equal(section().querySelector('summary').textContent, 'Merge triage · off');
});

test('the project section saves the changed rules in one request and shows the served values', async () => {
  const served = { ...TRIAGE, alwaysReview: ['db/**', 'infra/**'], maxFiles: 20 };
  const calls = await mount({ put: { 'PUT /api/v2/projects/p1/triage/settings': served } });
  const ta = section().querySelector('textarea');
  assert.equal(ta.value, 'db/**');
  ta.value = 'db/**\ninfra/**';
  ta.dispatchEvent(new window.Event('input', { bubbles: true }));
  const files = section().querySelector('input[name=maxFiles]');
  assert.equal(files.placeholder, '15');
  files.value = '20';
  files.dispatchEvent(new window.Event('input', { bubbles: true }));
  [...section().querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  for (let i = 0; i < 6; i += 1) await settle();
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.equal(puts[0].path, '/api/v2/projects/p1/triage/settings');
  assert.deepEqual(puts[0].body, { alwaysReview: ['db/**', 'infra/**'], maxFiles: 20 });
  assert.equal(section().querySelector('textarea').value, 'db/**\ninfra/**');
  assert.equal(section().querySelector('input[name=maxFiles]').value, '20');
});

test('after a save the page shows how many files each always-review pattern matches, and flags zero', async () => {
  const served = { ...TRIAGE, alwaysReview: ['db/**', 'dbb'], alwaysReviewMatches: [{ pattern: 'db/**', count: 4 }, { pattern: 'dbb', count: 0 }] };
  await mount({ put: { 'PUT /api/v2/projects/p1/triage/settings': served } });
  const ta = section().querySelector('textarea');
  ta.value = 'db/**\ndbb';
  ta.dispatchEvent(new window.Event('input', { bubbles: true }));
  [...section().querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  for (let i = 0; i < 6; i += 1) await settle();
  const rows = [...section().querySelectorAll('[data-always-matches] li')].map((li) => li.textContent);
  assert.deepEqual(rows, ['db/** matches 4 files', 'dbb matches no tracked file']);
});

test('editing the always-review patterns clears the counts of the last save', async () => {
  const served = { ...TRIAGE, alwaysReview: ['db/**', 'dbb'], alwaysReviewMatches: [{ pattern: 'db/**', count: 4 }, { pattern: 'dbb', count: 0 }] };
  await mount({ put: { 'PUT /api/v2/projects/p1/triage/settings': served } });
  const ta = section().querySelector('textarea');
  ta.value = 'db/**\ndbb';
  ta.dispatchEvent(new window.Event('input', { bubbles: true }));
  [...section().querySelectorAll('button')].find((b) => b.textContent === 'Save').click();
  for (let i = 0; i < 6; i += 1) await settle();
  assert.equal(section().querySelectorAll('[data-always-matches] li').length, 2);
  const again = section().querySelector('textarea');
  again.value = 'db/**\ndbb\ninfra';
  again.dispatchEvent(new window.Event('input', { bubbles: true }));
  assert.equal(section().querySelectorAll('[data-always-matches] li').length, 0, 'old counts left beside new patterns');
  await pollTick();
  for (let i = 0; i < 6; i += 1) await settle();
  assert.equal(section().querySelectorAll('[data-always-matches] li').length, 0, 'a repaint brought them back');
});

test('a form being typed in survives the poll repaint', async () => {
  await mount();
  const ta = section().querySelector('textarea');
  ta.value = 'half typed';
  ta.dispatchEvent(new window.Event('input', { bubbles: true }));
  await pollTick();
  for (let i = 0; i < 6; i += 1) await settle();
  assert.equal(section().querySelector('textarea').value, 'half typed');
});

test('a triage status that cannot be read is said so, not guessed', async () => {
  await mount({ triageStatus: 500 });
  assert.match(section().textContent, /Could not read the merge triage status/);
  assert.ok(!/shadow \(votes only\)/.test(section().querySelector('summary').textContent), 'no guessed mode');
  assert.equal(section().querySelectorAll('.triage-mode button').length, 0);
});

test('a reason that repeats a failed rule is shown once', () => {
  const t = { reasons: ['changes tests', 'looks risky'], failedRules: [{ n: 6, reason: 'changes tests' }, { n: 7 }] };
  assert.deepEqual(reasonLines(t), ['looks risky', 'Rule 6: changes tests', 'Rule 7 failed']);
  assert.deepEqual(reasonLines({ reasons: ['a'], failedRules: [] }), ['a']);
  assert.deepEqual(reasonLines(null), []);
});

test('agreementLabel shows a dash while a vote is open', () => {
  assert.equal(agreementLabel('agrees'), 'agrees');
  assert.equal(agreementLabel('differs'), 'differs');
  assert.equal(agreementLabel('open'), '—');
});
