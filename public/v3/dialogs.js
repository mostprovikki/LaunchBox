// The dialogs of /v3: plan a burst, plan the week, add a project (docs/design/v3/mock.js,
// vLayer). openFrame() is the box round each of them and round the search box (palette.js).
//
// LaunchBox makes the plan. lib/budget.js keeps the reserve, the end of the window and the
// space between two starts; nothing here does those sums. A dialog collects what is wanted,
// shows the plan that came back, and sends that same plan on the last button.
//
// The page's toast lies under a modal dialog, so what goes wrong is said inside it.
import { api, onAuthState } from '../v2/api.js';
import { fmtTokens } from '../v2/pages/jobs-logic.js';
import { BURST_PRESETS, blockedText, burnDownRows, burstConsequence, confidenceText, pct, splitCandidates, splitProjects } from '../v2/pages/plan-logic.js';
import { offReason } from './chrome.js';
import { whyNot } from './pages/projects-logic.js';
import { $, $$, btn, esc, hm, ic, mid, plural, put, say } from './ui.js';

const PLAN_MS = 300; // a slider speaks with each step
const MIN_GAP = 10; // minutes between two starts of the week plan, as in v2

const enc = encodeURIComponent;
const upper = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// ---- the box ------------------------------------------------------------------
let current = null; // the one that is open

/** A page may have drawn the control that had the focus again: this finds the new one. */
function focusBack(from) {
  let node = from;
  if (!from.isConnected) {
    const same = (n) => (from.id ? n.id === from.id : from.dataset.act ? n.dataset.act === from.dataset.act && n.dataset.v === from.dataset.v
      : !!from.getAttribute('href') && n.getAttribute('href') === from.getAttribute('href'));
    node = $$('button,a,input,select,textarea').find(same) ?? $('#main');
  }
  node?.focus({ preventScroll: true });
}

/**
 * Open a modal dialog, one at a time: null while another is open. `busy` holds it open
 * while a write waits for its answer, because closing would not take the write back.
 */
export function openFrame({ label, html, cls = '', onKey = null, onClose = null }) {
  if (current) return null;
  const from = document.activeElement ?? document.body;
  const node = document.createElement('dialog');
  node.className = 'scrim';
  // What a browser gives a dialog of its own and .scrim does not take back.
  node.style.cssText = 'width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;color:inherit';
  node.setAttribute('aria-label', label);
  node.innerHTML = `<div class="${`dlg ${cls}`.trim()}">${html}</div>`;

  const frame = { node, busy: false, close, get open() { return current === frame; } };

  function close({ focus = true } = {}) {
    if (current !== frame) return;
    current = null;
    window.removeEventListener('hashchange', onLeave);
    onClose?.();
    node.close();
    node.remove();
    if (focus) focusBack(from);
  }
  const ask = () => { if (!frame.busy) close(); };
  // The address changed under it: the page it was opened from is gone.
  const onLeave = () => { if (!frame.busy) close({ focus: false }); };

  function onTab(ev) {
    const all = $$('button,a[href],input,select,textarea,summary', node).filter((n) => !n.disabled);
    const at = all.indexOf(document.activeElement);
    const leaves = ev.shiftKey ? at <= 0 : at === all.length - 1;
    if (!leaves) return;
    ev.preventDefault();
    all.at(ev.shiftKey ? -1 : 0)?.focus();
  }

  node.addEventListener('keydown', (ev) => {
    if (ev.isComposing) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation(); // the page under it has an Escape of its own
      ask();
    } else if (ev.key === 'Tab') onTab(ev);
    else onKey?.(ev);
  });
  node.addEventListener('cancel', (ev) => { ev.preventDefault(); ask(); });
  node.addEventListener('close', () => close()); // the browser may close it without asking

  let inside = false; // the press began in the box, as when text is selected
  node.addEventListener('mousedown', (ev) => { inside = ev.target !== node; });
  node.addEventListener('click', (ev) => {
    // The frame of the page closes its menu on a click it does not know.
    ev.stopPropagation();
    if (ev.target === node && !inside) ask();
    inside = false;
    if (ev.target.closest('[data-act="cancel"]')) ask();
    if (ev.target.closest('a[href]') && !frame.busy) { close({ focus: false }); $('#main')?.focus({ preventScroll: true }); }
  });

  document.body.append(node);
  current = frame;
  window.addEventListener('hashchange', onLeave);
  node.showModal();
  return frame;
}

const head = (title, text) => `<h2 tabindex="-1">${title}</h2><p class="dim" style="margin-top:4px">${text}</p>`;
const note = (cls, title, text = '', more = '') => `<div class="why ${cls}" style="margin:14px 0 0">${ic(cls === 'w' ? 'pause' : 'fail')}<span><b>${esc(title)}</b> ${esc(text)}</span>${more}</div>`;
const cancel = (text = 'Cancel') => btn('cancel', text, { cls: 'quiet' });

/** The last button. While it is off it has no data-mutating: the sweep in main.js would switch it on. */
const lastBtn = (act, text, { on = true, wait = false } = {}) => (on ? btn(act, text, { cls: 'pri', writes: true })
  : `<button type="button" class="btn pri${wait ? ' wait' : ''}" disabled>${text}</button>`);

// ---- plan a burst, plan the week --------------------------------------------------
const NAMES = { five_hour: 'the 5-hour window', seven_day: 'the week' };
const inWords = (reason) => upper(String(reason).replace(/five_hour|seven_day/g, (k) => NAMES[k]));
const about = (n) => `about ${Number(Number(n).toPrecision(2))}% a run`;
const optional = (path) => api('GET', path).catch(() => null);

/** What is known of the budget window: how much of it a plan may use, at most. */
function roomOf(overview, key) {
  const h = overview?.headroom;
  const w = h?.available ? h.windows.find((x) => x.key === key) : null;
  if (!w || w.unknown) return { free: 0, percent: null, resetsAt: null, kept: 0 };
  const line = h.guard?.enforcing ? Math.min(100, w.reservePct) : 100;
  return { free: Math.max(0, Math.ceil(line - w.percent)), percent: w.percent, resetsAt: w.resetsAt, kept: Math.round(100 - line) };
}

const pickRow = (s, row, columns) => `<li style="grid-template-columns:${columns}"><input type="checkbox" data-act="pick" data-v="${esc(row.id)}" aria-label="${esc(row.name)}"${s.chosen.has(row.id) ? ' checked' : ''}>${row.count ?? ''}<span style="min-width:0"><span class="cut" style="display:block">${esc(row.name)}</span>${
  row.small ? `<small class="dim small" style="display:block">${esc(row.small)}</small>` : ''}</span><span class="dim nw">${esc(row.cost)}</span></li>`;

const BURST = {
  label: 'Plan a burst', window: 'five_hour', done: 'started', wait: 'One moment…', none: 'Pick at least one project.', no: 'No burst is possible right now.',
  plan: '/api/bursts/plan', send: '/api/bursts',

  async read(s, { projectId }) {
    const [overview, { projects }, bursts, pause] = await Promise.all([
      api('GET', '/api/v2/overview'), api('GET', '/api/projects'), optional('/api/bursts'), optional('/api/pause')]);
    const { eligible, excluded } = splitProjects(projects);
    const start = eligible.filter((p) => (projectId ? p.id === projectId : !p.heldAt)).map((p) => p.id);
    return { overview, rows: eligible, excluded, start, active: bursts?.active ?? null, paused: !!pause && pause.mode !== 'off' };
  },
  startPct: (free) => Math.min(free, BURST_PRESETS[0].budgetPct),
  intro: ({ room }) => (room.resetsAt ? `Work through beads before the window resets at ${hm(room.resetsAt)}.${room.kept ? ` Your ${room.kept}% reserve stays.` : ''}`
    : 'Work through beads, one after another, inside your budget.'),
  empty: '<p style="margin-top:14px">No project is active yet. Activate one first.</p>',

  rows(s) {
    for (const p of s.plan?.projects ?? []) s.costs.set(p.id, p.perRunPct);
    const small = (p) => (p.heldAt ? 'On hold: nothing starts here until you lift it.' : p.warning ? 'Its beads could not be read just now.' : '');
    const cost = (p) => [p.ready?.count == null ? 'not counted yet' : `${p.ready.count} ready`, s.costs.has(p.id) && about(s.costs.get(p.id))].filter(Boolean).join(', ');
    const why = { pending: 'not active yet', paused: 'paused', error: 'stopped by an error' };
    return s.rows.map((p) => pickRow(s, { id: p.id, name: p.name, small: small(p), cost: cost(p) }, '18px minmax(0,1fr) auto')).join('')
      + s.excluded.map((p) => `<li class="no" style="grid-template-columns:18px minmax(0,1fr) auto"><span></span><span class="cut">${esc(p.name)}</span><span>${esc(why[p.state] ?? p.state)}</span></li>`).join('');
  },
  more: () => '',

  ask: (s) => ({ window: 'five_hour', budgetPct: s.pct, projectIds: [...s.chosen], maxRuns: null, minGapMin: null }),
  button: (n) => `Start up to ${plural(n, 'run')}`,
  tell(s) {
    const { plan } = s;
    const n = plan.slots.length;
    const counts = plan.projects.map((p) => p.readyCount);
    const ready = counts.every(Number.isFinite) ? counts.reduce((a, b) => a + b, 0) : null;
    const guess = plan.estimate.source === 'learned' ? 'The size of a bead is a guess from past runs.'
      : `No bead has run here yet, so ${pct(plan.estimate.perRunPct)} for one run is only a guess.`;
    return `<p style="margin-top:14px">${esc(burstConsequence(plan, { startPct: s.room.percent }))}.</p><p class="dim small" style="margin-top:6px">${
      n > 1 ? `The first starts at ${hm(plan.slots[0])}, the last at ${hm(plan.slots.at(-1))}.` : `It starts at ${hm(plan.slots[0])}.`}${
      ready != null && ready < n ? ` Only ${ready} ${ready === 1 ? 'is' : 'are'} ready now.` : ''} ${guess}</p>`;
  },
  // The plan's own starts, as they came. LaunchBox checks them again.
  body: (s) => ({ window: s.plan.window, budgetPct: s.plan.budgetPct, projectIds: [...s.chosen], slots: s.plan.slots, maxRuns: null, minGapMin: null }),
  said: (_, plan) => `Burst started: up to ${plural(plan.slots.length, 'run')}. The first starts at ${hm(plan.slots[0])}.`,
};

const WEEK = {
  label: 'Plan this week', window: 'seven_day', done: 'planned', wait: 'Waiting for Touch ID…', none: 'Pick at least one job.', no: 'No plan is possible right now.',
  plan: '/api/budget/plan', send: '/api/budget/plan/apply',

  async read() {
    const [overview, list, tokens] = await Promise.all([
      api('GET', '/api/v2/overview'), api('GET', '/api/v2/plan-candidates?window=seven_day'), optional('/api/jobs/tokens?days=7')]);
    const { eligible, excluded } = splitCandidates(list.jobs);
    return { overview, rows: eligible, excluded, slotMax: list.slotMax ?? 200, tokens: tokens?.byJob ?? {}, start: eligible.filter((j) => j.enabled && j.type === 'claude').map((j) => j.id) };
  },
  startPct: (free) => free,
  intro: () => 'Run chosen jobs more often until the week resets, spread out, so what is left gets used.',
  empty: '<p style="margin-top:14px">No job can be planned yet. <a href="#jobs/new">Make a job</a></p>',

  rows: (s) => s.rows.map((j) => pickRow(s, {
    id: j.id, name: j.name,
    count: `<span class="mono">${s.tokens[j.id]?.tokens > 0 ? esc(fmtTokens(s.tokens[j.id].tokens)) : '–'}</span>`,
    small: [!j.enabled && 'Off now. A plan switches it on.', j.warning && `${upper(blockedText(j.blocked))}.`].filter(Boolean).join(' '),
    cost: j.source === 'learned' ? about(j.costPct) : `${about(j.costPct)}, a guess`,
  }, '18px 56px minmax(0,1fr) auto')).join(''),
  more: (s) => `<p class="dim small" style="margin-top:8px">The first number is its tokens of the last 7 days.${
    s.excluded.length ? ` ${plural(s.excluded.length, 'job')} that LaunchBox made for beads and branches cannot be planned.` : ''}</p>`,

  ask(s) {
    // LaunchBox takes at most slotMax starts at once, so with many cheap runs they lie further apart.
    const minutes = (Date.parse(s.room.resetsAt) - Date.now()) / 60_000;
    return { window: 'seven_day', targetPct: s.pct, deadline: null, jobIds: [...s.chosen], minGapMin: Math.max(MIN_GAP, Math.ceil(minutes / s.slotMax) || 0), maxConcurrent: 1 };
  },
  button: (n) => `Create ${plural(n, 'run')}`,
  tell(s) {
    const { plan } = s;
    const sure = confidenceText(plan, { candidates: s.rows.filter((j) => s.chosen.has(j.id)).map((j) => ({ ...j, chosen: true })) });
    const rows = burnDownRows(plan, { jobsById: new Map(s.rows.map((j) => [j.id, j])), startPct: s.room.percent });
    return `<p style="margin-top:14px">${plural(plan.slots.length, 'extra run')} until ${esc(mid(plan.horizonEnd))}, about ${Math.round(plan.estTotalPct)}% of the week.</p><p class="dim small" style="margin-top:6px">${esc(`${sure.title} ${sure.body}`)}</p>
<details class="fold panel"${s.unfolded ? ' open' : ''}><summary>When they start <span class="dim">and how full the week is then</span></summary><div><ul class="bl" style="margin:0;max-height:200px">${rows.map((r) => (
  `<li style="grid-template-columns:auto minmax(0,1fr) auto"><span class="mono">${esc(mid(r.at))}</span><span class="cut">${esc(r.jobName)}</span><span class="mono">${r.projectedPct == null ? '–' : pct(r.projectedPct)}</span></li>`)).join('')}</ul></div></details>`;
  },
  body: (s) => ({ slots: s.plan.slots.map(({ at, jobId }) => ({ at, jobId })) }),
  said: (r) => `${r.added === 1 ? '1 run is' : `${r.added} runs are`} planned.${r.enabled?.length ? ` Switched on: ${r.enabled.join(', ')}.` : ''}`,
};

function openPlan(kind, options = {}) {
  const s = {
    read: false, failed: null, room: null, rows: [], excluded: [], chosen: null, costs: new Map(), pct: null, first: null,
    active: null, paused: false, plan: null, reason: null, refused: null, unfolded: false,
  };
  let turn = 0;
  let timer = null;
  let reads = 0;
  let forget = null;
  const frame = openFrame({
    label: kind.label,
    html: `<div class="b"><div id="d-head">${head(kind.label, 'Reading…')}</div><div id="d-use"></div><div id="d-list"></div><div id="d-tell" role="status"></div></div><div class="ft" id="d-foot"></div>`,
    onClose() { clearTimeout(timer); turn++; forget?.(); },
  });
  if (!frame) return;
  const { node } = frame;
  const slot = (key, html) => put($(`#d-${key}`, node), html);
  $('h2', node).focus();

  // ---- drawing ----
  function useHtml() {
    if (!s.read || s.active || !s.room.free || !s.rows.length) return '';
    return `<div class="acts" style="margin-top:20px;flex-wrap:nowrap"><span>Use up to</span><input type="range" id="d-pct" min="1" max="${s.room.free}" value="${s.first}" aria-label="Use up to" style="flex:1"><b class="mono" id="d-pct-now" style="width:44px;text-align:right"></b></div>`;
  }

  function tellHtml() {
    const off = offReason();
    if (off) return note('w', off, 'Nothing can be planned until it answers.');
    if (s.failed != null) return note('b', 'This could not be read.', s.failed, btn('reload', 'Try again', { cls: 'sm' }));
    if (!s.read) return '';
    const refused = s.refused ? note('b', s.refused) : '';
    if (s.active) {
      const b = s.active;
      const used = Math.max(0, (b.currentPct ?? b.startPct) - b.startPct);
      return `${refused}<p style="margin-top:14px">${plural(b.runs, 'run')} started, ${Number(used.toFixed(1))}% of ${Number(b.budgetPct)}% used.</p><p class="dim small" style="margin-top:6px">Only one burst goes at a time. If you stop it, a run that goes on now still ends by itself.</p>`;
    }
    if (!s.rows.length) return '';
    const paused = s.paused ? note('w', 'LaunchBox is paused.', 'Resume it first, then a burst can start.') : '';
    return refused + paused + (!s.chosen.size ? `<p class="dim" style="margin-top:14px">${kind.none}</p>`
      : s.reason != null ? note('w', kind.no, s.reason)
        : s.plan ? kind.tell(s) : '<p class="dim" style="margin-top:14px">Making the plan…</p>');
  }

  function footHtml() {
    if (s.active) return cancel('Close') + (frame.busy ? lastBtn('', 'One moment…', { on: false, wait: true }) : btn('stop-burst', 'Stop the burst', { writes: true }));
    const n = s.plan?.slots.length ?? 0;
    const text = frame.busy ? kind.wait : n ? kind.button(n) : s.read && s.chosen.size && s.reason == null && !offReason() ? 'One moment…' : 'Nothing fits';
    return (frame.busy ? '' : cancel()) + lastBtn('send', text, { on: !!n && !frame.busy && !s.paused && !offReason(), wait: frame.busy });
  }

  function slide() {
    const range = $('#d-pct', node);
    if (!range) return;
    range.style.setProperty('--v', `${s.room.free > 1 ? (s.pct - 1) / (s.room.free - 1) * 100 : 100}%`);
    put($('#d-pct-now', node), `${s.pct}%`);
  }

  function draw() {
    if (!frame.open) return;
    if (s.read) put($('#d-head p', node), kind.intro(s));
    slot('use', useHtml());
    slide();
    const top = $('#d-list ul', node)?.scrollTop ?? 0;
    const rows = s.read && !s.active ? kind.rows(s) : '';
    slot('list', !s.read || s.active ? '' : (rows ? `<ul class="bl">${rows}</ul>` : '') + (s.rows.length ? kind.more(s) : kind.empty));
    const list = $('#d-list ul', node);
    if (list) list.scrollTop = top;
    s.unfolded = $('#d-tell details', node)?.open ?? s.unfolded;
    slot('tell', tellHtml());
    slot('foot', footHtml());
    for (const n of $$('input', node)) n.disabled = frame.busy;
    // The button that had the focus is off now, or gone.
    if (!node.contains(document.activeElement)) $('h2', node).focus();
  }

  // ---- reading ----
  function replan() {
    clearTimeout(timer);
    const mine = ++turn;
    s.plan = null;
    s.reason = null;
    draw();
    if (!s.read || s.active || !s.chosen.size || offReason()) return;
    timer = setTimeout(async () => {
      let plan = null;
      let reason = null;
      try {
        const r = await api('POST', kind.plan, kind.ask(s));
        if (r.ok) plan = r; else reason = inWords(r.reason);
      } catch (err) {
        reason = err.data?.reason ? inWords(err.data.reason) : offReason() ? null : whyNot(err, 'planned');
      }
      if (mine !== turn) return; // something else is wanted by now
      Object.assign(s, { plan, reason });
      draw();
    }, PLAN_MS);
  }

  async function load() {
    const mine = ++reads;
    s.failed = null;
    draw();
    try {
      const got = await kind.read(s, options);
      if (mine !== reads || !frame.open) return;
      const { overview, start, ...rest } = got;
      Object.assign(s, rest, { read: true, room: roomOf(overview, kind.window) });
      // A second read keeps what was picked, as far as it is still there.
      s.chosen = new Set((s.chosen ? [...s.chosen] : start).filter((id) => s.rows.some((r) => r.id === id)));
      // With nothing free LaunchBox is asked all the same: it says why nothing fits.
      s.pct = Math.min(s.pct ?? (kind.startPct(s.room.free) || 1), s.room.free || 1);
      s.first = s.pct;
    } catch (err) {
      if (mine !== reads || !frame.open) return;
      s.failed = whyNot(err, 'read') ?? '';
      draw();
      return;
    }
    const waits = document.activeElement === $('h2', node);
    replan();
    if (waits) $('#d-pct', node)?.focus();
  }

  // ---- the last button ----
  /** Send one thing. True when it was done; if not, the dialog says why and stays. */
  async function write(path, body, done) {
    frame.busy = true;
    s.refused = null;
    draw();
    let r = null;
    let failed = null;
    try { r = await api('POST', path, body); } catch (err) { failed = err; }
    frame.busy = false;
    if (!failed) return r ?? {};
    const why = whyNot(failed, done);
    s.refused = why && upper(why);
    // Not approved: the plan is as good as before. Anything else means that things changed.
    if (!failed.code) await load();
    draw();
    $('#d-foot .btn:last-child:not(:disabled)', node)?.focus();
    return null;
  }

  async function send() {
    const { plan } = s;
    const r = await write(kind.send, kind.body(s), kind.done);
    if (!r) return;
    frame.close();
    say(kind.said(r, plan), '', 6000);
  }

  async function stopBurst() {
    if (!await write(`/api/bursts/${enc(s.active.id)}/cancel`, {}, 'stopped')) return;
    frame.close();
    say('No more beads start from the burst.');
  }

  node.addEventListener('click', (ev) => {
    const act = ev.target.closest('button')?.dataset.act;
    if (frame.busy) return;
    if (act === 'send' && s.plan) send();
    else if (act === 'stop-burst') stopBurst();
    else if (act === 'reload') load();
  });
  node.addEventListener('input', (ev) => {
    if (ev.target.id === 'd-pct') s.pct = Number(ev.target.value);
    else return;
    s.refused = null;
    replan();
  });
  node.addEventListener('change', (ev) => {
    const { act, v } = ev.target.dataset;
    if (act !== 'pick') return;
    if (ev.target.checked) s.chosen.add(v); else s.chosen.delete(v);
    s.refused = null;
    replan();
  });

  // It answers again: go on where it stopped.
  let was = offReason();
  forget = onAuthState(() => {
    const now = offReason();
    if (now === was) return;
    was = now;
    if (now || frame.busy) draw();
    else if (!s.read) load();
    else if (!s.plan) replan();
    else draw();
  });
  load();
}

/** Plan a burst. `projectId` picks one project instead of all that may run. */
export const openBurst = ({ projectId = null } = {}) => openPlan(BURST, { projectId });
export const openWeek = () => openPlan(WEEK);

// ---- add a project ----------------------------------------------------------------
export function openAdd() {
  const s = { roots: null, found: null, busy: null, error: null };
  const frame = openFrame({
    label: 'Add a project',
    html: `<form novalidate><div class="b">${head('Add a project', 'Adding it starts nothing. You activate it after.')}<div class="form" style="margin-top:18px">
<label class="f"><span>Folder</span><input class="in mono" id="d-path" placeholder="~/code/my-app" autocomplete="off" spellcheck="false" aria-describedby="d-path-err"></label></div>
<p class="err" id="d-path-err" role="alert" hidden></p><div id="d-found" style="margin-top:18px"></div></div><div class="ft" id="d-foot"></div></form>`,
  });
  if (!frame) return;
  const { node } = frame;
  const path = $('#d-path', node);

  function foundHtml() {
    if (!s.roots) return '';
    const title = '<span class="lab">In your project folders</span>';
    if (!s.roots.length) return `${title}<p class="dim">No project folder is set. <a href="#settings">Set one in Settings</a></p>`;
    if (!s.found) {
      return `${title}<p class="dim" style="margin-bottom:10px;overflow-wrap:anywhere">Adds every folder with a .scheduler.json in <span class="mono">${esc(s.roots.join(', '))}</span>. None of them is activated.</p>${
        s.busy === 'discover' ? '<button type="button" class="btn sm wait" disabled>Looking…</button>' : btn('discover', 'Look there and add them', { cls: 'sm', writes: true })}`;
    }
    if (!s.found.length) return `${title}<p class="dim">No folder with a .scheduler.json is there.</p>`;
    return `${title}<ul class="bl" style="margin-top:0">${s.found.map(({ project: p, created, errors }) => (
      `<li style="grid-template-columns:minmax(0,1fr) auto"><span style="min-width:0"><a class="cut" style="display:block" href="#projects/${esc(enc(p.id))}">${esc(p.name)}</a><small class="mono dim small cut" style="display:block">${esc(p.path)}</small></span><span>${
        errors?.length ? 'has mistakes in its .scheduler.json' : created ? 'added' : 'was here already'}</span></li>`)).join('')}</ul>`;
  }

  function draw() {
    if (!frame.open) return;
    const err = $('#d-path-err', node);
    err.hidden = !s.error;
    err.textContent = s.error ?? '';
    if (s.error) path.setAttribute('aria-invalid', 'true'); else path.removeAttribute('aria-invalid');
    path.disabled = !!s.busy;
    put($('#d-found', node), foundHtml());
    put($('#d-foot', node), (s.busy ? '' : cancel(s.found ? 'Close' : 'Cancel')) + lastBtn('add', s.busy === 'add' ? 'One moment…' : 'Add this folder', { on: !s.busy, wait: s.busy === 'add' }));
    if (!node.contains(document.activeElement)) $('h2', node).focus();
  }

  async function write(name, url, body) {
    s.busy = name;
    s.error = null;
    frame.busy = true;
    draw();
    let r = null;
    try { r = await api('POST', url, body); } catch (err) { s.error = whyNot(err, 'added') ?? offReason(); }
    s.busy = null;
    frame.busy = false;
    return r;
  }

  async function add() {
    if (s.busy) return;
    const value = path.value.trim();
    // LaunchBox would read any other path from the folder it was started in.
    if (!/^(\/|~\/)./.test(value)) {
      s.error = 'Type the whole path of the folder.';
      draw();
      path.focus();
      return;
    }
    const r = await write('add', '/api/projects', { path: value });
    if (!r) { draw(); path.focus(); return; }
    frame.close({ focus: false });
    location.hash = `#projects/${enc(r.project.id)}`;
    $('#main')?.focus({ preventScroll: true });
    if (r.errors?.length) say(`${r.project.name} is added, but its .scheduler.json has mistakes: ${r.errors.join(' ')}`, 'err', 8000);
    else say(`${r.project.name} is added. It is not active yet.`);
  }

  async function discover() {
    const r = await write('discover', '/api/projects/discover');
    if (r) s.found = r.found;
    draw();
    ($('#d-found a', node) ?? $('[data-act="discover"]', node) ?? $('h2', node)).focus();
  }

  // Enter in the only field of a form sends it.
  $('form', node).addEventListener('submit', (ev) => { ev.preventDefault(); add(); });
  path.addEventListener('input', () => { if (s.error) { s.error = null; draw(); } });
  node.addEventListener('click', (ev) => {
    const act = ev.target.closest('button')?.dataset.act;
    if (act === 'add') add();
    else if (act === 'discover' && !s.busy) discover();
  });

  draw();
  path.focus();
  api('GET', '/api/projects').then((r) => { s.roots = r.roots ?? []; draw(); }, () => {}); // the field works without it
}
