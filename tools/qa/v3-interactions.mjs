// What tools/qa/v2-interactions.mjs asks of /v3 with --ui v3 (claude-scheduler-6ei.17). That
// file boots the sandbox, seeds it and reports; the rules are in interaction-rules.mjs. Like
// the v2 part, this only drives and collects.
//
// Keys and mouse are real ones, sent through CDP: :focus-visible, a modal <dialog> and the
// pointer on a control that is off do not behave the same for an event made by a script.
import { sleep } from '../screenshots/cdp.mjs';
import { waitFor } from '../screenshots/seed.mjs';
import { resolveHash } from './audit-rules.mjs';
import {
  DIALOG_CONTRACT, V3_DIALOGS, V3_FILTERS, V3_OFF, evaluateAppbarPollFocus, evaluateDegraded, evaluateDialog, evaluateFilter,
  evaluateHoverTip, evaluateKeyboardWalk, evaluateRecovery, hasVisibleFocusIndicator,
} from './interaction-rules.mjs';

const TAB_STEPS = 40;
const FRAME_POLL_MS = 15_000; // POLL_MS in public/v3/chrome.js
const FRAME_POLL = '/api/v2/guards'; // only the frame asks for it
const PAGE_POLLS_MS = 20_000; // at most: the page asks every 4 s and the frame every 15 s, but a busy Mac is slower

export async function driveV3({ page, conn, api, ids, base, token, pressTab, log }) {
  const findings = [];
  const add = (label, found) => {
    findings.push(...found);
    log(`  ${found.length ? '✗' : '✓'} ${label}`);
    for (const f of found) log(`      ${f.detail}`);
  };
  /** True as soon as the page says so, false when the time is over. */
  const until = async (fn, arg, ms = 5000) => {
    for (const end = Date.now() + ms; ;) {
      if (await page.eval(fn, arg)) return true;
      if (Date.now() > end) return false;
      await sleep(100);
    }
  };
  const there = (sel) => !!document.querySelector(sel) && !document.querySelector(sel).disabled;
  const absent = (sel) => !document.querySelector(sel);
  const escape = async () => {
    const key = { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
    await conn.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const mouse = (type, x, y, more = {}) => conn.send('Input.dispatchMouseEvent', { type, x, y, ...more });
  const clickAt = async (x, y) => {
    for (const type of ['mousePressed', 'mouseReleased']) await mouse(type, x, y, { button: 'left', clickCount: 1 });
  };

  // What the lists and the form need. Named, never the first of a list.
  const { jobs } = await api.get('/api/jobs');
  const named = (word) => jobs.find((j) => j.name.includes(word));
  const alpha = named('alpha');
  if (!alpha || !named('beta')) throw new Error('the seeded jobs are not there, so nothing can be measured');
  for (const job of [alpha, named('beta')]) await api.post(`/api/jobs/${job.id}/run`, {});
  await waitFor(async () => (await api.get('/api/runs?limit=10')).runs.filter((r) => r.status === 'ok').length >= 2, 20_000, 'the two seeded runs');
  const all = { ...ids, jobId: alpha.id };
  const go = async (hash) => { await page.goto(`${base}${resolveHash(hash, all)}`); await sleep(400); };

  await page.goto(`${base}#token=${token}`);
  await sleep(900);

  // ------------------------------------------------------- dialogs
  log('\n· dialogs');
  for (const d of V3_DIALOGS) {
    const { name, without = [] } = d;
    const results = {};
    const open = async () => {
      // Plan a burst is there only after bd has listed the beads.
      if (!await until(there, d.open, 20_000)) return false;
      await page.eval((sel) => { const n = document.querySelector(sel); n.focus(); n.click(); }, d.open);
      return until(there, '.scrim');
    };
    const closed = () => until(absent, '.scrim', 1500);
    await go('#sessions'); // so that nothing of the dialog before is left
    await go(d.route);
    results.opens = await open();
    if (!results.opens) {
      for (const key of DIALOG_CONTRACT) results[key] = 'the dialog never opened';
      add(name, evaluateDialog({ name, results, without }));
      continue;
    }
    await sleep(300);
    Object.assign(results, await page.eval(() => {
      const box = document.querySelector('.scrim');
      // A <dialog> opened with showModal() has role and aria-modal by itself.
      const node = box.matches('dialog:modal') ? box : box.querySelector('[role="dialog"][aria-modal="true"]');
      const label = (node?.getAttribute('aria-label') ?? document.getElementById(node?.getAttribute('aria-labelledby'))?.textContent ?? '').trim();
      return {
        role: node && label.length > 2 ? true : `modal: ${!!node}, name: "${label}"`,
        focusInside: box.contains(document.activeElement) || `focus is on ${document.activeElement?.tagName ?? 'nothing'} outside the dialog`,
      };
    }));
    await escape();
    results.escapeCloses = await closed() || 'Escape left the dialog open';
    if (results.escapeCloses === true) await open();
    await clickAt(4, 4); // the corner of the window: the backdrop, for each of them
    results.backdropCloses = await closed() || 'a click beside it left the dialog open';
    if (d.close) {
      if (results.backdropCloses === true) await open();
      await page.eval((sel) => document.querySelector(`.scrim ${sel}`)?.click(), d.close);
      results.closeButtonCloses = await closed() || 'its button left the dialog open';
    }
    add(name, evaluateDialog({ name, results, without }));
    // One that does not close would cover all that is measured after it.
    if (!await closed()) { await page.goto('about:blank'); await page.goto(`${base}${resolveHash(d.route, all)}`); await sleep(900); }
  }

  // ------------------------------------------------------- filters
  log('\n· live filters');
  for (const [route, query, row] of V3_FILTERS) {
    await go(route);
    await until(there, row, 15_000);
    const expectedId = 'the search box';
    const before = await page.eval((sel) => {
      const box = document.querySelector('.split input[type=search]');
      box?.focus();
      return box ? document.querySelectorAll(sel).length : null;
    }, row);
    // One key after the other: a page drawn again between two of them takes the focus away.
    for (const ch of query) { await conn.send('Input.insertText', { text: ch }); await sleep(40); }
    await sleep(300);
    const now = before === null ? {} : await page.eval((sel, name) => {
      const box = document.querySelector('.split input[type=search]');
      const has = document.activeElement;
      return { after: document.querySelectorAll(sel).length, focusedId: has === box ? name : has?.tagName, caret: box.selectionStart };
    }, row, expectedId);
    add(`${route} "${query}": ${before} → ${now.after} rows`, evaluateFilter({ surface: route, query, before, expectedId, expectedCaret: query.length, ...now }));
    // The search outlives the visit.
    await page.eval(() => {
      const box = document.querySelector('.split input[type=search]');
      if (box) { box.value = ''; box.dispatchEvent(new Event('input', { bubbles: true })); }
    });
  }

  // -------------------------------------------------- keyboard walk
  log('\n· keyboard walk');
  await go('#jobs/:jobId');
  await until(there, '[data-act="save"]', 15_000);
  await page.eval(() => {
    document.activeElement?.blur();
    window.__qaKey = (n) => `${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : ''}[${n.dataset.act ?? n.getAttribute('href') ?? n.dataset.m ?? n.type ?? ''}]`;
    window.__qaLook = (n) => { const c = getComputedStyle(n); return { outlineWidth: c.outlineWidth, outlineStyle: c.outlineStyle, boxShadow: c.boxShadow, borderColor: c.borderTopColor }; };
    window.__qaRest = new Map([...document.querySelectorAll('a[href],button,input,select,textarea,summary,[tabindex="0"]')].map((n) => [window.__qaKey(n), window.__qaLook(n)]));
  });
  const stops = [];
  for (let i = 0; i < TAB_STEPS; i++) {
    await pressTab(conn);
    await sleep(35);
    const stop = await page.eval(() => {
      const n = document.activeElement;
      if (!n || n === document.body || n === document.documentElement) return null;
      const key = window.__qaKey(n);
      return { key, resting: window.__qaRest.get(key) ?? null, focused: window.__qaLook(n) };
    });
    if (stop) stops.push({ ...stop, visibleIndicator: hasVisibleFocusIndicator(stop) });
  }
  add(`${stops.length} stops`, evaluateKeyboardWalk({ stops }));

  // --------------------------------------------- the poll and the focus
  log('\n· the side bar keeps the focus through its poll');
  let polls = 0; // counted here: the page's own list of requests stops at 250
  const off = conn.onEvent((m) => { if (m.method === 'Network.requestWillBeSent' && m.params.request.url.endsWith(FRAME_POLL)) polls++; });
  for (const target of ['.state-btn', '.nav a[href="#runs"]']) {
    await page.eval(() => { document.activeElement?.blur(); window.__qaNode = null; });
    let startedOnChip = false;
    for (let i = 0; i < 80 && !startedOnChip; i++) {
      await pressTab(conn);
      startedOnChip = await page.eval((sel) => {
        const n = document.activeElement;
        if (!n?.matches(sel)) return false;
        window.__qaNode = n;
        return true;
      }, target);
    }
    polls = 0;
    if (startedOnChip) await sleep(2 * FRAME_POLL_MS + 2000);
    const pollsSeen = polls;
    const kept = await page.eval(() => ({ sameNode: !!window.__qaNode?.isConnected, focusStillOnChip: !!window.__qaNode && document.activeElement === window.__qaNode }));
    add(`${target}: ${pollsSeen} polls`, evaluateAppbarPollFocus({ target, poll: FRAME_POLL, startedOnChip, pollsSeen, ...kept }));
  }
  off();

  // ------------------------------------------------ LaunchBox is gone
  log('\n· LaunchBox does not answer');
  const controls = () => page.eval(() => [...document.querySelectorAll('[data-mutating]')].map((n) => ({
    key: `${n.dataset.act ?? n.id}["${(n.textContent || n.getAttribute('aria-label') || '').trim().slice(0, 24)}"]`, disabled: !!n.disabled, tip: n.getAttribute('data-tip'),
  })));
  // Waited for, not slept for: a fixed time measured the load of the Mac. What is found after
  // the wait is judged as before, so a page that never reacts still fails.
  const allAre = (off) => { const all = [...document.querySelectorAll('[data-mutating]')]; return all.length > 0 && all.every((n) => n.disabled === off); };
  await conn.send('Network.setBlockedURLs', { urls: ['*/api/*'] });
  try {
    await until(allAre, true, PAGE_POLLS_MS);
    const down = await controls();
    add(`${down.length} controls that write are off`, evaluateDegraded({ controls: down, reasonPattern: V3_OFF }));
    const spot = await page.eval(() => {
      const n = [...document.querySelectorAll('[data-mutating][data-tip]:disabled')].find((x) => x.getBoundingClientRect().width > 0);
      if (!n) return null;
      n.scrollIntoView({ block: 'center' });
      const r = n.getBoundingClientRect();
      return { key: n.dataset.act, reason: n.getAttribute('data-tip'), x: r.x + r.width / 2, y: r.y + r.height / 2 };
    });
    let tip = {};
    if (spot) {
      await mouse('mouseMoved', 2, 2);
      await mouse('mouseMoved', spot.x, spot.y);
      await sleep(200);
      tip = await page.eval(() => { const n = document.getElementById('tip'); return { shown: !!n && !n.hidden, text: n?.textContent ?? null }; });
    }
    add('the pointer shows why', evaluateHoverTip({ key: spot?.key, reason: spot?.reason, ...tip }));
  } finally {
    await conn.send('Network.setBlockedURLs', { urls: [] });
  }
  await until(allAre, false, PAGE_POLLS_MS);
  // In v3 a control that is off for a reason of its own has no data-mutating, so each must be back.
  const back = await controls();
  add(`${back.length} controls are back`, evaluateRecovery({ controls: back }));

  return findings;
}
