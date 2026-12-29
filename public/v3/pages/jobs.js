// Jobs: the list at the left, one job as a form at the right (docs/design/v3/README.md,
// section 2). #jobs is the list, #jobs/<id> changes a job, #jobs/new makes one, and
// #jobs/new?copy=<id> starts from a copy.
//
// Like Runs, each part has its own slot, so a poll draws only what changed. The form is
// job-form.js, and a poll never draws it while something is typed in it.
import { api, failureToast } from '../../v2/api.js';
import { openWeek } from '../dialogs.js';
import { formToBody } from '../../v2/pages/job-form-logic.js';
import { filterJobs, fmtTokens, scheduleDescribe } from '../../v2/pages/jobs-logic.js';
import { $, btn, esc, ic, mid, plural, put, say } from '../ui.js';
import { createForm, isDirty, newDraft, setEnabled, sourceOf } from './job-form.js';

const POLL_MS = 4000;
const RESULTS = 7;
const NARROW = '(max-width:940px)'; // where v3.css turns the side bar into icons
const PAUSED = /^paused \((soft|hard)\)$/; // the two pauses that also stop a start by hand

const enc = encodeURIComponent;
const isLive = (run) => run?.status === 'running' || run?.status === 'queued';

// A job that LaunchBox made for a bead, or to check a branch. Its schedule is spent and it
// is started by the poller. PUT /api/jobs/:id drops the bead's id from it, so it has no
// switch and no form here.
const isMade = (job) => !!job.params?._beadId || job.params?._kind === 'triage';
const nameOf = (job) => job.params?._beadTitle ?? job.name;

/** Why a write was not done; null while the banner says it. `done` is the verb: "saved". */
function whyNot(err, done) {
  if (err.code === 'unreachable') return `LaunchBox did not answer, so it is not known if this was ${done}. Look again before you repeat it.`;
  // v2's words for these two name its own Submit button.
  if (err.code === 'approval_denied') return `Touch ID was cancelled. Nothing was ${done}.`;
  if (err.code === 'approval_timeout') return `Touch ID got no answer. Nothing was ${done}.`;
  return failureToast(err);
}

// ---- what outlives a visit ----------------------------------------------------
const seen = { jobs: null, extensions: new Map(), tokens: {}, results: new Map() }; // results: job id -> {key, list}
const pick = { id: null, from: null, q: '', made: false };
const busy = new Map(); // job id -> the action that waits for its answer
let draft = null; // the open form
let armed = null; // the job whose Delete was tapped once
let paused = null; // the job that a pause kept from starting

const jobOf = (id) => seen.jobs?.find((j) => j.id === id) ?? null;
const keyNow = () => (pick.id === 'new' ? `new?${pick.from ?? ''}` : pick.id);

function keep(job) {
  seen.jobs = jobOf(job.id) ? seen.jobs.map((j) => (j.id === job.id ? job : j)) : [...(seen.jobs ?? []), job];
}

/** The draft of what is open now. A form without a change follows its job. */
function takeDraft() {
  if (draft && draft.key !== keyNow()) draft = null;
  if (!pick.id || !seen.jobs) return;
  const isNew = pick.id === 'new';
  const job = jobOf(isNew ? pick.from : pick.id);
  if (job ? isMade(job) : !isNew || pick.from) {
    if (!draft?.saving) draft = null;
    return;
  }
  const stale = draft && !isNew && !draft.saving && draft.source !== sourceOf(job) && !isDirty(draft);
  if (!draft || stale) draft = newDraft({ key: keyNow(), job, clone: isNew, extensions: seen.extensions });
}

// ---- markup -------------------------------------------------------------------
const FRAME = `<div class="split"><div class="list"><div class="lh"><div class="top"><h1 style="font-size:var(--t-pane)">Jobs</h1><a class="btn sm" href="#jobs/new">${ic('plus')}New job</a></div>
<input class="in" type="search" placeholder="Find a job" aria-label="Find a job"></div><div class="ls"></div></div><div class="pane"></div></div>`;

const bars = '<div class="sk" style="margin-top:14px;width:70%"></div><div class="sk" style="margin-top:14px;width:45%"></div>'.repeat(3);
const none = (title, more, button = '') => `<div class="none"><b>${title}</b>${more}${button}</div>`;
const again = btn('reload', 'Try again');
const noJob = none('No job yet', '<span> A job runs Claude or a command on a schedule.</span>', `<a class="btn pri" href="#jobs/new">${ic('plus')}New job</a>`);

function resultsHtml(job) {
  const list = seen.results.get(job.id)?.list ?? [];
  if (!list.length) return '';
  const cls = list.map((s) => (s === 'ok' ? '' : s === 'fail' || s === 'timeout' ? 'f' : 's'));
  const label = `The last ${plural(list.length, 'run')}: ${cls.filter((c) => c === 'f').length || 'none'} failed`;
  return `<span class="hist" role="img" aria-label="${label}">${cls.map((c) => `<i${c && ` class="${c}"`}></i>`).join('')}</span>`;
}

function whenText(job) {
  if (busy.get(job.id) === 'on') return 'Waiting for Touch ID…';
  if (isLive(job.lastRun)) return 'Runs now';
  if (isMade(job)) return job.params._beadId ?? 'Checks a branch';
  if (!job.enabled) return 'Off';
  return job.nextFire ? `Next ${mid(job.nextFire)}` : scheduleDescribe(job.schedule);
}

function rowHtml(job) {
  const id = esc(job.id);
  const row = `<button type="button" class="item nd" id="${esc(`j-${job.id}`)}" data-act="job" data-v="${id}"${job.id === pick.id ? ' aria-current="true"' : ''}><span style="min-width:0"><b class="cut">${esc(nameOf(job))}</b><small class="cut">${
    esc(whenText(job))}</small></span><span class="r">${resultsHtml(job)}</span></button>`;
  if (isMade(job)) return row;
  // Without data-mutating while it waits: the sweep in main.js would switch it on again.
  return `<div class="irow">${row}<input type="checkbox" class="sw" role="switch" data-act="toggle" data-v="${id}" aria-label="${esc(job.name)} on"${job.enabled ? ' checked' : ''}${busy.has(job.id) ? ' disabled' : ' data-mutating'}></div>`;
}

function rowsHtml() {
  const found = filterJobs(seen.jobs, { query: pick.q });
  if (!found.length) return none('No job matches', '<span> Try another word.</span>');
  const own = found.filter((j) => !isMade(j));
  const made = found.filter(isMade);
  const open = pick.made || !!pick.q.trim() || made.some((j) => j.id === pick.id);
  return own.map(rowHtml).join('') + (!made.length ? ''
    : `<div style="padding:12px 0 4px"><button type="button" class="btn quiet sm" data-act="made" aria-expanded="${open}">Made by LaunchBox, ${made.length}</button></div>${open ? made.map(rowHtml).join('') : ''}`)
    + (pick.q.trim() ? '' : `<div style="padding:4px 0 12px">${btn('week', 'Plan this week', { cls: 'sm quiet' })}</div>`);
}

function writer(act, job, text, cls = '') {
  const now = busy.get(job.id);
  if (!now) return btn(act, text, { cls, data: { v: job.id }, writes: true });
  return `<button type="button" class="${`btn ${now === act ? 'wait ' : ''}${cls}`.trim()}" disabled>${now !== act ? text : act === 'delete' ? 'Waiting for Touch ID…' : 'One moment…'}</button>`;
}

const backHtml = (narrow) => (narrow ? `<a class="btn quiet sm" data-act="back" href="#jobs" style="margin:0 0 12px -11px">${ic('back')}All jobs</a>` : '');

function headHtml(job, narrow) {
  if (!job) return `${backHtml(narrow)}<div class="ph"><div><h2 tabindex="-1">New job</h2><p>Runs by itself at the times you set.</p></div></div>`;
  const results = resultsHtml(job);
  const tokens = seen.tokens[job.id]?.tokens;
  const facts = [
    results && `Last runs ${results}`, tokens > 0 && `<span class="mono">${fmtTokens(tokens)}</span> tokens in 7 days`,
    job.lastRun ? `<a href="#runs?job=${esc(enc(job.id))}">See its runs</a>` : 'It has not run yet',
  ].filter(Boolean).join(' &nbsp;');
  const run = isLive(job.lastRun) ? `<a class="btn" href="#runs/${esc(enc(job.lastRun.id))}">See the run</a>`
    : job.params?._kind === 'triage' ? '' : writer('run', job, 'Run now');
  const ask = paused !== job.id ? '' : `<div class="why w" role="alert" style="margin:16px 0 0">${ic('pause')}<span>LaunchBox is paused, so it did not start.</span><div class="acts">${
    writer('force', job, 'Run it once anyway', 'sm')}${btn('no-force', 'Not now', { cls: 'quiet sm' })}</div></div>`;
  return `${backHtml(narrow)}<div class="ph"><div><h2 tabindex="-1">${esc(nameOf(job))}</h2><p>${facts}</p></div><div class="acts">${run}${
    isMade(job) ? '' : btn('copy', 'Copy', { cls: 'quiet', data: { v: job.id } })}</div></div>${ask}`;
}

function topHtml() {
  const { errors, refused } = draft;
  const text = errors.length ? `Not saved. ${plural(errors.length, 'field needs', 'fields need')} a change.` : refused;
  return text ? `<div class="why b" role="alert" style="margin:0">${ic('fail')}<span>${esc(text)}</span></div>` : '';
}

function deleteHtml(job) {
  const sure = armed === job.id || busy.get(job.id) === 'delete';
  return writer('delete', job, sure ? 'Delete it for good' : 'Delete job', sure ? 'bad armed push' : 'bad quiet push')
    + (sure ? '<p class="reason">Its past runs and their logs are deleted too.</p>' : '');
}

function actsHtml(job) {
  const save = draft.saving ? '<button type="submit" class="btn wait pri" disabled>Waiting for Touch ID…</button>'
    : `<button type="submit" class="btn pri" data-act="save" data-mutating>${draft.id ? 'Save changes' : 'Create job'}</button>`;
  return `<div class="acts">${save}<a class="btn quiet" href="#jobs">Cancel</a>${job ? deleteHtml(job) : ''}</div>`;
}

function madeHtml(job) {
  const { _beadId: beadId } = job.params;
  return `<p style="margin:22px 0">${beadId ? `LaunchBox made this job for the bead <span class="mono">${esc(beadId)}</span> and starts it by itself. To change what it does, change the bead.`
    : 'LaunchBox made this job to check a branch before you merge it. There is nothing to change here.'}</p><div class="acts">${deleteHtml(job)}</div>`;
}

const ASK = `<div class="panel savebar" role="alertdialog" aria-label="Leave without saving?" style="flex-wrap:wrap"><b>Leave without saving?</b><span class="dim">What you typed is lost.</span>${
  btn('stay', 'Stay', { cls: 'push' })}${btn('leave', 'Leave', { cls: 'bad' })}</div>`;

// ---- the page -----------------------------------------------------------------
export default function jobs({ id, query }, host) {
  const before = pick.id;
  Object.assign(pick, { id, from: id === 'new' ? query.get('copy') || null : null });
  armed = null;
  paused = null;
  const here = location.hash;
  // Another job in the same page: the list, its scroll and the focus stay.
  const stays = !!host.firstElementChild?.matches('.split') && !!$('.lh a[href="#jobs/new"]', host);
  if (!stays) host.innerHTML = FRAME;
  const root = host.firstElementChild;
  const [list, rows, pane, box] = ['.list', '.ls', '.pane', 'input[type=search]'].map((s) => $(s, root));
  if (box.value !== pick.q) box.value = pick.q;
  const small = window.matchMedia?.(NARROW);

  let gone = false;
  let reading = null; // the read that is under way
  let old = false; // something was done here since it began: its answer is of no use
  let failed = null; // {why}: the last read failed
  let form = null; // {n, set, view} of the draft that is drawn
  let leaveTo = null; // where the reader wanted to go when the page asked

  // ---- drawing ----
  function drawForm(job, narrow) {
    if (put(pane, `<div class="in-pane"><div id="j-head"></div><form id="j-form" class="form" novalidate><div id="j-top"></div><fieldset id="j-set" class="form" style="margin:0;border:0;padding:0;min-width:0"></fieldset><div id="j-acts"></div></form><div id="j-ask"></div></div>`) || !form) {
      form?.view.stop();
      const set = $('#j-set', pane);
      // The fieldset stays while the form goes from job to job, so it listens only once.
      form = { n: null, set, view: createForm(set, () => seen.extensions, onTyped) };
    }
    if (form.n !== draft.n) { form.n = draft.n; form.view.show(draft); }
    put($('#j-head', pane), headHtml(job, narrow));
    form.set.disabled = draft.saving;
    drawTop();
    put($('#j-acts', pane), actsHtml(job));
    put($('#j-ask', pane), leaveTo === null ? '' : ASK);
  }

  function drawTop() {
    const top = $('#j-top', pane);
    put(top, topHtml());
    top.hidden = !top.firstChild;
  }

  function onTyped() {
    draft.refused = null;
    drawTop();
  }

  function drawPane(narrow) {
    const job = pick.id === 'new' ? null : jobOf(pick.id);
    if (draft) { drawForm(job, narrow); return; }
    form?.view.stop();
    form = null;
    const back = narrow ? '<a class="btn" data-act="back" href="#jobs">All jobs</a>' : '';
    if (job) put(pane, `<div class="in-pane">${headHtml(job, narrow)}${madeHtml(job)}</div>`);
    else if (!pick.id) put(pane, seen.jobs && !seen.jobs.length ? noJob : none('Pick a job to change it', '<span> Or make a new one.</span>'));
    else if (seen.jobs) put(pane, none('This job is not here', '<span> It was deleted, or the address is wrong.</span>', back));
    else put(pane, failed ? none('This job could not be read', esc(failed.why), again + back) : `<div class="in-pane"><p class="dim">Reading the job…</p><div aria-hidden="true">${bars}</div></div>`);
  }

  function draw() {
    if (gone) return;
    const narrow = !!small?.matches;
    const had = root.contains(document.activeElement) ? document.activeElement : null;
    const inPane = !!had && pane.contains(had);
    takeDraft();
    rows.toggleAttribute('aria-busy', !seen.jobs && !failed);
    put(rows, seen.jobs ? (seen.jobs.length ? rowsHtml() : narrow ? noJob : '') : failed ? none('The jobs could not be read', ` ${esc(failed.why)}`, again)
      : `<div style="padding:14px 10px"><p class="dim">Reading the jobs…</p><div aria-hidden="true">${bars}</div></div>`);
    drawPane(narrow);
    list.hidden = narrow && !!pick.id;
    pane.hidden = narrow && !pick.id;
    root.style.gridTemplateColumns = narrow ? 'minmax(0,1fr)' : '';
    // What had the focus is gone: stay close to it, or the keyboard starts at the top again.
    // A button that only waits gets it back from refocus().
    const waits = draft?.saving || busy.has(had?.dataset.v);
    if (had && !waits && !root.contains(document.activeElement)) (inPane ? $('.ph h2', pane) : $('.item[aria-current]', rows) ?? box)?.focus({ preventScroll: true });
  }

  /** A button that waits is off and loses the focus. Give it back when it is on again. */
  function refocus(act, jobId = null) {
    if (gone) return;
    const now = document.activeElement;
    if (now && now !== document.body && now !== $('.ph h2', pane)) return;
    const node = [...root.querySelectorAll(`[data-act="${act}"]`)].find((n) => !n.disabled && (jobId === null || n.dataset.v === jobId));
    node?.focus({ preventScroll: true });
  }

  // ---- reading ----
  /** The last results of the jobs that are shown, asked for again only after another run. */
  async function readResults() {
    const want = seen.jobs.filter((j) => (!isMade(j) || j.id === pick.id) && seen.results.get(j.id)?.key !== `${j.lastRun?.id}:${j.lastRun?.status}`);
    await Promise.all(want.map(async (job) => {
      const key = `${job.lastRun?.id}:${job.lastRun?.status}`;
      if (!job.lastRun) { seen.results.set(job.id, { key, list: [] }); return; }
      try {
        // A few more than are shown: one that still runs has no result yet.
        const { runs } = await api('GET', `/api/runs?job=${enc(job.id)}&limit=${RESULTS + 5}`);
        seen.results.set(job.id, { key, list: runs.filter((r) => !isLive(r)).slice(0, RESULTS).map((r) => r.status).reverse() });
      } catch { /* the next poll asks again */ }
    }));
    if (want.length) draw();
  }

  async function read() {
    let got = null;
    let error = null;
    do {
      old = false;
      try {
        const [j, e, t] = await Promise.all([
          api('GET', '/api/jobs'), api('GET', '/api/extensions'), api('GET', '/api/jobs/tokens?days=7').catch(() => null),
        ]);
        got = { jobs: j.jobs, extensions: new Map(e.extensions.map((x) => [x.id, x])), tokens: t?.byJob ?? seen.tokens };
        error = null;
      } catch (err) { error = err; }
    } while (old && !gone);
    if (gone) return; // the page belongs to somebody else now
    if (error) {
      const why = failureToast(error) ?? ''; // null while the banner says it already
      if (why && why !== failed?.why && seen.jobs) say(why, 'err');
      failed = { why };
      if (!seen.jobs) draw();
      return;
    }
    failed = null;
    Object.assign(seen, got);
    draw();
    form?.view.tick();
    await readResults();
  }

  // A slow answer is not asked for twice.
  function load() {
    if (!gone) reading ??= read().finally(() => { reading = null; });
    return reading;
  }

  /** After a write: an answer that was on its way is older than it. */
  function reload() {
    old = !!reading;
    draw();
    return load();
  }

  // ---- what a control does ----
  async function save() {
    const mine = draft;
    if (!mine || mine.saving) return;
    mine.refused = null;
    if (!form.view.check()) {
      drawTop();
      form.view.wrong()?.focus();
      return;
    }
    const isNew = !mine.id;
    mine.saving = true;
    draw();
    let job = null;
    try {
      job = await api(isNew ? 'POST' : 'PUT', isNew ? '/api/jobs' : `/api/jobs/${enc(mine.id)}`, formToBody(mine.form));
    } catch (err) {
      // The server names no field, so its sentences are shown as they are.
      const list = err.data?.errors;
      mine.refused = Array.isArray(list) && list.length ? `Not saved. LaunchBox says:\n${list.join('\n')}` : whyNot(err, 'saved');
    }
    mine.saving = false;
    if (!job) {
      if (gone && mine.refused) say(mine.refused, 'err');
      draw();
      refocus('save');
      return;
    }
    keep(job);
    say(`Saved.${job.enabled && job.nextFire ? ` Next run ${mid(job.nextFire)}.` : ''}`);
    const open = draft === mine;
    if (open) { draft = null; leaveTo = null; }
    if (gone) return;
    if (isNew && open) { location.hash = `#jobs/${enc(job.id)}`; return; }
    reload();
    refocus('save');
  }

  async function toggle(jobId) {
    const job = jobOf(jobId);
    if (!job || busy.has(jobId)) return;
    const enabled = !job.enabled;
    busy.set(jobId, enabled ? 'on' : 'off'); // only switching on asks for Touch ID
    draw();
    try {
      const next = await api('PUT', `/api/jobs/${enc(jobId)}`, { enabled });
      keep(next);
      if (draft?.id === jobId) {
        setEnabled(draft, next);
        if (form?.n === draft.n) form.view.refresh();
      }
    } catch (err) {
      const why = whyNot(err, 'changed');
      if (why) say(why, 'err');
    }
    busy.delete(jobId);
    if (gone) return;
    reload();
    refocus('toggle', jobId);
  }

  async function run(jobId, force) {
    const job = jobOf(jobId);
    if (!job || busy.has(jobId)) return;
    paused = null;
    busy.set(jobId, force ? 'force' : 'run');
    draw();
    let next = null;
    try {
      next = await api('POST', `/api/jobs/${enc(jobId)}/run`, force ? { force: true } : {});
    } catch (err) {
      const why = err.code === 'unreachable' ? whyNot(err, 'started') : failureToast(err);
      if (why) say(why, 'err');
    }
    busy.delete(jobId);
    const reason = next?.meta?.skipReason;
    const started = !!next && next.status !== 'skipped';
    // A start that a guard refused is answered with a run too, one that never ran.
    if (next && !started) {
      if (PAUSED.test(reason ?? '') && !gone && pick.id === jobId) paused = jobId;
      else say(reason ? `It did not start: ${reason}` : `${nameOf(job)} is running already.`, 'err');
    }
    if (started) say(next.status === 'queued' ? `${nameOf(job)} waits for a free place.` : `${nameOf(job)} runs now.`);
    if (gone) return;
    if (started && next.id && !(draft && (isDirty(draft) || draft.saving))) { location.hash = `#runs/${enc(next.id)}`; return; }
    reload();
    refocus(paused ? 'force' : 'run');
  }

  async function remove(jobId) {
    if (busy.has(jobId)) return;
    if (armed !== jobId) { armed = jobId; draw(); return; }
    armed = null;
    busy.set(jobId, 'delete');
    draw();
    let done = false;
    try {
      await api('DELETE', `/api/jobs/${enc(jobId)}`);
      done = true;
      say('Job deleted.');
    } catch (err) {
      const why = whyNot(err, 'deleted');
      if (why) say(why, 'err');
    }
    busy.delete(jobId);
    if (done) {
      seen.jobs = seen.jobs.filter((j) => j.id !== jobId);
      if (draft?.id === jobId) { draft = null; leaveTo = null; }
    }
    if (gone) return;
    if (done && pick.id === jobId) { location.hash = '#jobs'; return; }
    reload();
    refocus('delete');
  }

  // ---- leaving a changed form ----
  // It listens before the router does (a capturing listener goes first), so a link, the
  // side bar and the Back button are all held here, and the form is never taken away.
  function onHash(ev) {
    const to = location.hash;
    if (!draft || !isDirty(draft) || to === here || /[#&?]token=/.test(to)) return;
    ev.stopImmediatePropagation();
    history.replaceState(null, '', `${location.pathname}${location.search}${here}`);
    leaveTo = to;
    draw();
    $('[data-act="stay"]', pane)?.focus();
  }

  function stay() {
    leaveTo = null;
    draw();
    $('#jf-name', pane)?.focus({ preventScroll: true });
  }

  function leave() {
    const to = leaveTo;
    draft = null;
    leaveTo = null;
    location.hash = to;
  }

  const onUnload = (ev) => { if (draft && isDirty(draft)) ev.preventDefault(); };

  // ---- listening ----
  function onClick(ev) {
    const node = ev.target.closest('[data-act]');
    if (!node || node.disabled) return;
    const { act, v } = node.dataset;
    // The switch shows what is saved, and that is known only after the answer.
    if (act === 'toggle') { ev.preventDefault(); toggle(v); return; }
    if (act === 'delete') { remove(v); return; }
    if (armed) { armed = null; draw(); }
    if (act === 'job') location.hash = `#jobs/${enc(v)}`;
    else if (act === 'copy') location.hash = `#jobs/new?copy=${enc(v)}`;
    else if (act === 'made') { pick.made = node.getAttribute('aria-expanded') !== 'true'; draw(); }
    else if (act === 'week') openWeek();
    else if (act === 'reload') load();
    else if (act === 'run' || act === 'force') run(v, act === 'force');
    else if (act === 'no-force') { paused = null; draw(); refocus('run'); }
    else if (act === 'stay') stay();
    else if (act === 'leave') leave();
  }

  function onInput(ev) {
    if (ev.target !== box) return;
    pick.q = box.value;
    draw();
  }

  const onSubmit = (ev) => { ev.preventDefault(); save(); };
  const onKey = (ev) => { if (ev.key === 'Escape' && !ev.isComposing && leaveTo !== null) stay(); };

  const listeners = [[root, 'click', onClick], [root, 'input', onInput], [root, 'submit', onSubmit], [root, 'keydown', onKey], [window, 'beforeunload', onUnload]];
  for (const [node, name, fn] of listeners) node.addEventListener(name, fn);
  window.addEventListener('hashchange', onHash, true);
  small?.addEventListener('change', draw);

  draw();
  if (before !== id) pane.scrollTop = 0;
  if (id === 'new' && draft) $('#jf-name', pane)?.focus({ preventScroll: true });
  else if (stays && small?.matches && before !== id) {
    // One of the two is hidden now, and the focus was in it.
    const row = [...rows.querySelectorAll('.item')].find((n) => n.dataset.v === before) ?? $('.item', rows);
    (id ? $('[data-act="back"]', pane) : row)?.focus({ preventScroll: true });
  }
  load();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    form?.view.stop();
    clearInterval(timer);
    small?.removeEventListener('change', draw);
    for (const [node, name, fn] of listeners) node.removeEventListener(name, fn);
    window.removeEventListener('hashchange', onHash, true);
    // Runs keeps a list and a pane that it finds, and these are not its own.
    if (!/^#jobs(?![^/?&])/.test(location.hash)) host.innerHTML = '';
  };
}
