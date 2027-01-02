// The Mac page of /v3 (claude-scheduler-b81): the words, then the page in jsdom. The answers have
// the shape of GET /api/v2/mac, which tests/mac-load.test.js gets from the real code.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';
import { headline, others, pct, rows, size, span, summary, talk } from '../public/v3/pages/mac-logic.js';
import { settle } from './helpers.js';

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60_000).toISOString();
const s = (o = {}) => ({ key: 'pane:p1', name: 'Film', title: 'Cut the film', kind: 'pane', pct: 30, rss: 4.3e9, main: 'ffmpeg', heavy: false, heavySince: null, note: null, canAsk: true, askedAt: null, ...o });
const heavy = (o = {}) => s({ heavy: true, heavySince: ago(12), ...o });
const note = (o = {}) => ({ text: 'video export', since: ago(5), until: ago(-20), over: false, ...o });
const mac = (sessions = [], o = {}) => ({ ready: true, asOf: ago(0), cores: 15, load: 9, total: 42, busy: false, sessions, others: [], ...o });
const one = (x) => rows(mac([x]), NOW).shown[0];

test('sizes, shares and times in words', () => {
  assert.deepEqual([pct(0), pct(0.4), pct(17.6)], ['0%', 'under 1%', '18%']);
  assert.deepEqual([size(4.3e9), size(12e6)], ['4.3 GB', '12 MB']);
  assert.deepEqual([span(5000), span(12 * 60_000), span(3_600_000), span(80 * 60_000)], ['1 min', '12 min', '1 h', '1 h 20 min']);
});

test('the headline names a heavy session, and claims nothing before the numbers', () => {
  assert.equal(headline(mac([], { ready: false })), 'Measuring the Mac');
  assert.equal(headline(mac([s(), heavy({ name: 'Tests' })])), 'Tests uses the most');
  assert.equal(headline(mac([s()], { busy: true })), 'The Mac is busy');
  assert.equal(headline(mac([s()])), 'The Mac is calm');
  assert.equal(summary(mac()), '42% of its power is in use.');
  assert.match(summary(mac([], { load: 160 })), /Programs wait for their turn: 160 at once, for 15 cores\./);
});

test('the line under a session: its note, a note that is over, heavy without one', () => {
  assert.equal(one(s()).line, null);
  assert.match(one(heavy({ note: note() })).line.text, /^“video export” until \d\d:\d\d$/);
  assert.equal(one(heavy({ note: note() })).line.kind, 'note');
  const over = one(heavy({ note: note({ over: true, until: ago(3) }) })).line;
  assert.deepEqual([over.kind, /was to end at/.test(over.text)], ['warn', true]);
  assert.deepEqual(one(heavy()).line, { kind: 'warn', text: 'Heavy for 12 min, and it left no note' });
});

test('only a heavy session can be asked, once in five minutes, and only when it can read', () => {
  assert.equal(one(s()).ask, null);
  assert.deepEqual(one(heavy()).ask, { off: null });
  assert.match(one(heavy({ askedAt: ago(2) })).ask.off, /^Asked at/);
  assert.deepEqual(one(heavy({ askedAt: ago(6) })).ask, { off: null });
  assert.match(one(heavy({ canAsk: false, kind: 'run' })).ask.off, /Stop it in Runs/);
  assert.match(one(heavy({ canAsk: false, kind: 'session' })).ask.off, /not an agent in a herdr tab/);
});

test('a session that does nothing is only counted, unless it left a note', () => {
  const r = rows(mac([s({ key: 'a', pct: 0.2 }), s({ key: 'b', pct: 0 }), s({ key: 'c', pct: 0, note: note() })]), NOW);
  assert.deepEqual([r.shown.map((x) => x.key), r.quiet], [['c'], '2 more sessions use almost nothing.']);
  assert.equal(rows(mac([s({ pct: 0 })]), NOW).quiet, '1 more session uses almost nothing.');
});

test('other programs: the five largest', () => {
  const list = Array.from({ length: 7 }, (_, i) => ({ name: `p${i}`, pct: 9 - i, rss: i ? 1e9 : 0 }));
  assert.deepEqual(others(mac([], { others: [...list, { name: 'z', pct: 0.5, rss: 1 }] })).map((o) => o.name), ['p0', 'p1', 'p2', 'p3', 'p4']);
  assert.match(others(mac([], { others: list }))[0].facts, /too short/);
});

// ------------------------------------------------------------------ the page

async function open(t, answer, messages = []) {
  const dom = new JSDOM(readFileSync(join(import.meta.dirname, '..', 'public', 'v3', 'index.html'), 'utf8'), { url: 'http://127.0.0.1:43410/#mac' });
  const real = Object.fromEntries(['window', 'document', 'location', 'history', 'localStorage', 'fetch', 'setInterval', 'clearInterval'].map((k) => [k, globalThis[k]]));
  for (const k of ['document', 'location', 'history', 'localStorage']) globalThis[k] = dom.window[k];
  globalThis.window = dom.window;
  const w = { answer, messages, sent: [], reply: { status: 200, body: { asked: 'Film' } }, timers: new Map() };
  let id = 0;
  globalThis.setInterval = (fn, ms) => { w.timers.set(++id, [fn, ms]); return id; };
  globalThis.clearInterval = (n) => w.timers.delete(n);
  globalThis.fetch = async (path, init) => {
    if (init.method === 'GET') { assert.ok(['/api/v2/mac', '/api/v2/agent-messages'].includes(path), path); return { ok: true, status: 200, text: async () => JSON.stringify(path === '/api/v2/mac' ? w.answer : { messages: w.messages }) }; }
    w.sent.push([init.method, path, JSON.parse(init.body)]);
    return { ok: w.reply.status < 400, status: w.reply.status, text: async () => JSON.stringify(w.reply.body) };
  };
  const { default: page } = await import(`../public/v3/pages/mac.js?n=${Math.random()}`);
  const host = document.getElementById('page');
  const stop = page({}, host);
  t.after(() => {
    stop();
    assert.equal(w.timers.size, 0, 'the page leaves no timer behind');
    Object.assign(globalThis, real);
  });
  await settle();
  return { w, host, poll: async () => { for (const [fn] of w.timers.values()) fn(); await settle(); } };
}
const text = (n) => n?.textContent.replace(/\s+/g, ' ').trim();

test('the page: names and notes are text, never markup', async (t) => {
  const bad = '<img src=x onerror=alert(1)>';
  const { host } = await open(t, mac([heavy({ name: bad, title: bad, main: bad, note: note({ text: bad }) })], { others: [{ name: bad, pct: 5, rss: 1 }] }));
  assert.equal(host.querySelectorAll('img').length, 0);
  assert.match(text(host.querySelector('.use p')), /“<img src=x onerror=alert\(1\)>” until/);
  assert.match(text(host.querySelector('h1')), /<img/);
});

test('the page: one button on the heavy session, and it asks that one', async (t) => {
  const { w, host } = await open(t, mac([heavy({ key: 'pane:w1' }), s({ key: 'pane:w2', name: 'Other', pct: 9 })]));
  const buttons = [...host.querySelectorAll('button')];
  assert.deepEqual(buttons.map(text), ['Ask to slow down']);
  assert.ok(buttons[0].hasAttribute('data-mutating'));
  w.answer = mac([heavy({ key: 'pane:w1', askedAt: new Date().toISOString() })]);
  buttons[0].click();
  await settle();
  assert.deepEqual(w.sent, [['POST', '/api/v2/mac/ask', { key: 'pane:w1' }]]);
  assert.equal(text(document.getElementById('toast')), 'Film was asked to slow down.');
  assert.equal(host.querySelector('button'), null);
  assert.match(text(host.querySelector('.do')), /^Asked at/);
});

test('the page: a refusal is said, and the button works again', async (t) => {
  const { w, host } = await open(t, mac([heavy()]));
  w.reply = { status: 409, body: { error: 'it waits for an answer from you: open its tab' } };
  host.querySelector('button').click();
  await settle();
  assert.match(text(document.getElementById('toast')), /waits for an answer from you/);
  assert.equal(host.querySelector('button').disabled, false);
});

test('the page follows the numbers', async (t) => {
  const { w, host, poll } = await open(t, mac([], { ready: false, total: null }));
  assert.equal(text(host.querySelector('h1')), 'Measuring the Mac');
  assert.equal(host.querySelector('.sgroup'), null);
  w.answer = mac([heavy()]);
  await poll();
  assert.equal(text(host.querySelector('h1')), 'Film uses the most');
  assert.match(text(host.querySelector('.use')), /Film Cut the film ?mostly ffmpeg, 4\.3 GB ?Heavy for 12 min, and it left no note 30%/);
  w.answer = mac([]);
  await poll();
  assert.match(text(host), /No session is open\./);
});

// ------------------------------------------------ what agents told each other (a4v.5.5)

const msg = (o = {}) => ({ id: 1, from: 'claude:Film@w1:p1', to: 'agy:Spare@w2:p1', text: 'wait for my merge', at: ago(3), read: true, ...o });

test('a message says from whom, to whom, when, and if it was read', () => {
  const { shown } = talk([msg(), msg({ id: 2, from: 'agy@w2:p1', read: false })], NOW, false);
  assert.deepEqual([shown[0].from, shown[0].to, shown[0].text], ['Claude in Film', 'Antigravity in Spare', 'wait for my merge']);
  assert.match(shown[0].when, /^(today|yesterday) \d\d:\d\d$/);
  assert.match(shown[1].when, /^(today|yesterday) \d\d:\d\d, not read yet$/);
  assert.equal(shown[1].from, 'Antigravity in tab w2:p1');
});

test('the page: what an agent wrote is text, never markup', async (t) => {
  const bad = '<img src=x onerror=alert(1)>';
  const { host } = await open(t, mac([]), [msg({ text: bad, from: `claude:${bad}@w1:p1` })]);
  assert.equal(host.querySelectorAll('img').length, 0);
  assert.equal(text(host.querySelector('#m-talk .use p')), bad);
});

test('the page: five messages, then all of them; without messages there is no such part', async (t) => {
  const { w, host, poll } = await open(t, mac([]), Array.from({ length: 8 }, (_, i) => msg({ id: i, text: `n${i}` })));
  const shown = () => [...host.querySelectorAll('#m-talk .use p')].map(text);
  assert.deepEqual(shown(), ['n0', 'n1', 'n2', 'n3', 'n4']);
  assert.equal(text(host.querySelector('#m-talk h3')), 'What agents told each other');
  const all = host.querySelector('#m-talk button');
  assert.equal(text(all), 'Show 3 more');
  all.click(); await settle();
  assert.equal(shown().length, 8);
  assert.equal(host.querySelector('#m-talk button'), null);
  w.messages = []; await poll();
  assert.equal(host.querySelector('#m-talk'), null);
  assert.deepEqual(w.sent, [], 'reading sends nothing');
});
