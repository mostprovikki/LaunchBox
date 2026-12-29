// Today, the first page of /v3 (docs/design/v3/README.md, section 2): the headline, two
// cards, and at the side the budget, what runs now and what LaunchBox used. What to say
// is today-logic.js; the frame's banner says when LaunchBox does not answer.
//
// The frame of the page is written once and each part has its own slot, so a poll draws
// only the part that changed. #needs is drawn by needs.js, the list of things that need
// you, and by nothing here.
import { api, failureToast } from '../../v2/api.js';
import { setNeedCount } from '../chrome.js';
import { $, esc, ic, minuteOfDay, paintNow, put, say } from '../ui.js';
import { createNeeds } from './needs.js';
import { dialModel, greeting, headline, isFirstUse, nextCard, runningRows, sinceCard, spendRows } from './today-logic.js';

const POLL_MS = 8000;
const CARD_MIN = 5 * 60; // the cards have the sky of five hours ago and five hours ahead

// The last good answers. They outlive a visit to another page, so coming back shows
// them at once.
const seen = { today: null, overview: null };
const needs = createNeeds(); // outlives a visit too: a typed answer is not lost

// An answer in some other shape is "nothing yet", not a page that breaks half way.
const isToday = (r) => !!(r?.since?.counts && r.next?.fires && r.needs);
const isOverview = (r) => !!(r?.headroom?.windows && r.running?.runs && r.spend);

// ---- the parts, as markup ---------------------------------------------------
const FRAME = `<h1 id="t-head"></h1><section class="be" id="t-cards" aria-label="Before and next"></section>
<div class="cols"><div><div id="t-note"></div><div id="needs"></div></div>
<div class="aside"><section id="t-dial"></section><section id="t-running"></section><section id="t-spend" hidden></section></div></div>`;

const FIRST = `<h1>Set up LaunchBox</h1><p class="dim" style="margin-top:10px;font-size:15px">It runs Claude for you while you are away, inside a budget you set.</p>
<ol class="panel steps"><li><b>1</b><div><h3>Add a project</h3><p>A folder with a git repo and beads in it.</p></div><a class="btn pri" href="#projects">Add a project</a></li>
<li><b>2</b><div><h3>Activate it</h3><p>LaunchBox starts nothing in a project until you do this, with Touch ID.</p></div></li>
<li><b>3</b><div><h3>Pick beads</h3><p>Or give LaunchBox a job that runs on a schedule.</p></div><a class="btn" href="#jobs/new">Make a job</a></li></ol>`;

const SKELETON = `<div class="panel" style="padding:18px 20px;display:grid;gap:16px">${
  '<div class="sk" style="width:62%"></div><div class="sk" style="width:38%"></div>'.repeat(3)}</div>`;

const card = (minutes, body) => `<div style="${paintNow(minuteOfDay() + minutes)}">${body}</div>`;

function sinceHtml(c) {
  const nums = c.nums.map((x) => `<button type="button" data-act="tally" data-v="${x.key}" data-to="#runs?filter=${x.filter}"><b>${Number(x.n)}</b><span>${x.text}</span></button>`);
  return `<h3>${esc(c.title)}</h3><div class="nums">${nums.join('')}</div>${nums.length ? '' : '<p class="say">Nothing ran</p>'}${
    c.more ? `<p class="more">${esc(c.more)}</p>` : ''}`;
}

function nextHtml(c) {
  const rows = c.rows.map((r) => `<li><button type="button" data-act="job" data-v="${esc(r.jobId)}" data-to="#jobs/${esc(encodeURIComponent(r.jobId))}"><span class="mono">${esc(r.at)}</span><b class="cut">${esc(r.name)}</b><span>${esc(r.note)}</span></button></li>`);
  return `<h3>${esc(c.title)}</h3>${rows.length ? `<ul>${rows.join('')}</ul>` : `<p class="say">${esc(c.big)}</p><p>${esc(c.text)}</p>`}${
    c.more ? `<p class="more">${esc(c.more)}</p>` : ''}${c.link ? `<a class="btn sm" href="${c.link.href}">${esc(c.link.text)}</a>` : ''}`;
}

// The dial: 270 degrees, from the lower left. The colour runs from night to sun; the
// browser mixes it from the tokens, so it follows the theme.
const R = 76;
const ROUND = 2 * Math.PI * R;
const ARC = ROUND * 0.75;
const STOPS = [0, 0.45, 0.68, 0.84, 1.01];
const arc = (from, length, stroke, more = '') => `<circle cx="94" cy="94" r="${R}" fill="none" stroke="${stroke}" stroke-width="14" stroke-dasharray="${(ARC * length / 100).toFixed(1)} ${ROUND.toFixed(1)}" stroke-dashoffset="${(-ARC * from / 100).toFixed(1)}" transform="rotate(135 94 94)"${more}/>`;

function dialColour(percent) {
  const f = percent / 100;
  const k = STOPS.findIndex((_, i) => f < STOPS[i + 1]);
  return `color-mix(in srgb,var(--dial-${k + 1}) ${Math.round((f - STOPS[k]) / (STOPS[k + 1] - STOPS[k]) * 100)}%,var(--dial-${k}))`;
}

function usedArc(used) {
  const n = Math.max(1, Math.round(used / 2));
  const step = used / n;
  const end = (135 + 270 * used / 100) * Math.PI / 180;
  // Each piece reaches a little into the next one, or a gap shows between them.
  const pieces = Array.from({ length: n }, (_, i) => arc(i * step, Math.min(step + 0.4, used - i * step), dialColour(i * step)));
  return `<g data-part="used">${arc(0, 0.1, dialColour(0), ' stroke-linecap="round"')}${pieces.join('')}<circle cx="${(94 + R * Math.cos(end)).toFixed(1)}" cy="${(94 + R * Math.sin(end)).toFixed(1)}" r="12" fill="var(--sun)" stroke="var(--page)" stroke-width="4"/></g>`;
}

function dialHtml(d) {
  const reserve = d.kept ? arc(100 - d.kept, d.kept, 'url(#t-hatch)', ' data-part="reserve"') : '';
  const wk = d.week;
  return `<a class="bud" href="#settings" aria-label="${esc(`Budget. ${d.label}. This week ${wk.text}`)}"><span class="arc"><svg viewBox="0 0 188 188" aria-hidden="true"><defs><pattern id="t-hatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="5" fill="var(--hatch)"/></pattern></defs>${
    arc(0, 100, 'var(--line)', ' stroke-linecap="round"')}${reserve}${d.known ? usedArc(d.used) : ''}</svg><div><b${d.known ? '' : ' class="w"'}>${esc(d.big)}</b><span>${esc(d.small)}</span></div></span>
<span class="dim small" style="display:block;text-align:center">${esc(d.say)}</span>
<span class="l" style="margin-top:14px">This week<b>${esc(wk.text)}</b></span><span class="meter">${
  wk.width == null ? '' : `<i${wk.warn ? ' class="warn"' : ''} style="width:${wk.width}%"></i>`}${wk.line == null ? '' : `<u style="left:${wk.line}%"></u>`}</span></a>`;
}

function runningHtml(rows) {
  const list = rows.map((r) => `<button type="button" class="lrow" data-act="run" data-v="${esc(r.runId)}" data-to="#runs/${esc(encodeURIComponent(r.runId))}"><span class="r"><b class="cut">${esc(r.name)}</b><span class="mono dim nw">${esc(r.took)}</span></span>${
    r.note ? `<small class="dim small cut" style="display:block">${esc(r.note)}</small>` : ''}</button>`);
  return `<div class="sect"><h3>Running now</h3></div>${list.join('') || '<p class="dim">Nothing is running.</p>'}`;
}

function spendHtml(s) {
  return `<div class="sect"><h3>LaunchBox, last 7 days</h3><span class="push mono">${esc(s.total)}</span></div><div class="share" aria-hidden="true">${
    s.rows.map((r) => `<i style="flex:${Number(r.pct)}"></i>`).join('')}</div>${
    s.rows.map((r) => `<p class="key"><i></i><span class="cut">${esc(r.name)}</span><span class="push mono dim">${esc(r.text)}</span></p>`).join('')}`;
}

const unreadHtml = (errors) => errors.map((e) => `<div class="why w">${ic('fail')}<span><b>${esc(e.projectName)} could not be read.</b> Something in it may need you too. LaunchBox tries again every minute.</span><a class="btn sm" href="#projects/${esc(encodeURIComponent(e.projectId))}">Open it</a></div>`).join('');

// ---- drawing ----------------------------------------------------------------
function draw(root, failed) {
  const { today, overview } = seen;
  const now = Date.now();
  const first = !!today && isFirstUse(today, overview);
  if (root.dataset.frame !== String(first)) {
    root.dataset.frame = String(first);
    root.innerHTML = first ? FIRST : FRAME;
  }
  if (first) { root.removeAttribute('aria-busy'); return; }

  const waits = !today && !failed;
  root.toggleAttribute('aria-busy', waits);
  if (waits) root.setAttribute('aria-busy', 'true');
  const slot = (name, html) => {
    const host = $(`#t-${name}`, root);
    host.hidden = !html;
    put(host, html);
  };

  slot('head', today ? headline(needs.count(today), today.errors?.length) : failed ? 'This page could not be read' : greeting(now));
  slot('cards', today
    ? card(-CARD_MIN, sinceHtml(sinceCard(today.since, now))) + card(CARD_MIN, nextHtml(nextCard({ next: today.next, overview, now })))
    : failed ? '' : card(-CARD_MIN, '') + card(CARD_MIN, ''));
  slot('note', today ? unreadHtml(today.errors ?? []) : failed ? `<p>${esc(failed)}</p>` : SKELETON);
  needs.draw(today);
  slot('dial', overview || failed ? dialHtml(dialModel(overview?.headroom))
    : '<div class="sk" style="height:172px;border-radius:50%;width:172px;margin:0 auto"></div>');
  slot('running', overview ? runningHtml(runningRows(overview, now)) : '');
  const spend = overview && spendRows(overview.spend);
  slot('spend', spend ? spendHtml(spend) : '');
}

export default function today(_, host) {
  let gone = false;
  let reading = null; // the read that is under way
  let old = false; // something was done here since it began: its answer is of no use
  let failed = null; // why there is nothing to show; the last answer stays when there is one
  host.innerHTML = '<div class="today"></div>';
  const root = host.firstElementChild;

  async function read() {
    let t;
    let o;
    do {
      old = false;
      [t, o] = await Promise.allSettled([api('GET', '/api/v2/today'), api('GET', '/api/v2/overview')]);
    } while (old && !gone);
    if (old) return;
    if (t.status === 'fulfilled' && isToday(t.value)) { seen.today = t.value; needs.fresh(); }
    if (o.status === 'fulfilled' && isOverview(o.value)) seen.overview = o.value;
    if (gone) return; // the page belongs to somebody else now
    const err = [t, o].find((r) => r.status === 'rejected')?.reason;
    const why = err ? failureToast(err) : null; // null while the banner says it already
    if (why && why !== failed && seen.today) say(why, 'err');
    failed = why;
    if (t.status === 'fulfilled' && seen.today) setNeedCount(needs.count(seen.today));
    // While LaunchBox does not answer the page stands still: a clock that runs on
    // would say that the run does too.
    if (t.status === 'fulfilled' || o.status === 'fulfilled' || !seen.today) draw(root, failed);
  }

  // A slow answer is not asked for twice.
  function load() {
    if (!gone) reading ??= read().finally(() => { reading = null; });
    return reading;
  }

  const unmount = needs.mount(root, {
    redraw() {
      draw(root, failed);
      if (seen.today) setNeedCount(needs.count(seen.today));
    },
    reload() {
      old = !!reading;
      return load();
    },
  });

  root.addEventListener('click', (ev) => {
    const to = ev.target.closest('[data-to]')?.dataset.to;
    if (to) location.hash = to;
  });
  // The cards take their colours from the theme when they are drawn.
  const theme = new MutationObserver(() => draw(root, failed));
  theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  draw(root, failed);
  // Before the first read, so "since you last looked" is counted from the last visit
  // and not from this one. A visit that is not noted costs only that.
  api('POST', '/api/v2/visits').catch(() => {}).finally(load);
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    clearInterval(timer);
    theme.disconnect();
    unmount();
  };
}
