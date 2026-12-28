// Runs: the list at the left, one run with its log at the right (docs/design/v3/README.md,
// section 2). #runs is the list, #runs/<id> opens a run; ?filter= and ?job= narrow it.
//
// The frame is written once and each part has its own slot, so a poll draws only what
// changed: the focus, the search box, the scroll and a selection in the log stay. The log
// is asked for again while the run goes on, and only its new lines are added.
import { api, failureToast } from '../../v2/api.js';
import { beadRunStateKey } from '../../v2/state-vocab.js';
import { statusBucket, triggerLabel } from '../../v2/pages/runs-format.js';
import { $, $$, btn, esc, hm, ic, mid, plural, put, say } from '../ui.js';
import { took } from './today-logic.js';

const POLL_MS = 3000;
const LIMIT = 100;
const FAR = 5000; // how far back an address may point
const MAX_LINES = 5000; // of a log, from its end
const LATE_MS = 10_000; // a log may still get its last lines after its run has ended
const NARROW = '(max-width:940px)'; // where v3.css turns the side bar into icons

const FILTERS = [['all', 'All'], ['running', 'Now'], ['bad', 'Problems'], ['ok', 'Finished'], ['none', 'Not run']];
const OLD_FILTER = { active: 'running', fail: 'bad', stopped: 'none', skipped: 'none' }; // v2 wrote ?status=

// state -> [the word, its colour class in v3.css]. The state is beadRunStateKey()'s.
const LABEL = {
  ok: ['Finished', 'ok'], fail: ['Failed', 'fail'], timeout: ['Timed out', 'timeout'], killed: ['Stopped at once', 'killed'],
  stopped: ['Stopped', 'stopped'], skipped: ['Did not run', 'skipped'], running: ['Running', 'running'], queued: ['Waiting', 'queued'],
  stopping: ['Stopping…', 'running'], handed_back: ['Handed back', 'back'], stranded: ['Stuck', 'stranded'],
};
const labelOf = (state) => LABEL[state] ?? ['Unknown', 'unknown'];
const BY = {
  schedule: 'Its schedule', once: 'Its schedule', manual: 'You', retry: 'LaunchBox, after a failure',
  beads: 'LaunchBox, from its bead', burst: 'LaunchBox, in a burst', triage: 'LaunchBox, to check a branch',
};

// ---- what a run is ------------------------------------------------------------
const enc = encodeURIComponent;
const isLive = (run) => run.status === 'running' || run.status === 'queued';
const startOf = (run) => run.startedAt ?? run.createdAt;
const upper = (s) => s[0].toUpperCase() + s.slice(1);
const dayOf = (at) => upper(mid(at)).slice(0, -6); // without " 08:05"

/** Like Today, a run that left its bead claimed is not finished either. */
function stateOf(run) {
  const state = beadRunStateKey(run);
  return state === 'ok' && run.beadOutcome === 'stranded' ? 'stranded' : state;
}

function filterOf(run) {
  const state = stateOf(run);
  if (state === 'handed_back' || state === 'stranded') return 'bad';
  if (state === 'killed') return 'none'; // somebody stopped it: that is no problem to look at
  return { active: 'running', ok: 'ok', fail: 'bad', stopped: 'none', skipped: 'none' }[statusBucket(run.status)] ?? null;
}

/** {name, project, bead}: a bead's job is named "<project>: <title>", any other job has a folder. */
function nameOf(run, job) {
  if (!job) return { name: 'A deleted job', project: '', bead: null };
  const bead = job.params?._beadId ?? null;
  if (!bead) return { name: job.name, project: job.cwd?.split('/').filter(Boolean).at(-1) ?? '', bead };
  const cut = job.name.indexOf(': ');
  return { name: job.params._beadTitle ?? job.name.slice(cut + 2), project: cut > 0 ? job.name.slice(0, cut) : '', bead };
}

/** The tries of one bead on one day are one row. */
const groupKey = (run, job) => (job?.params?._beadId
  ? JSON.stringify([job.params._projectId, job.params._beadId, dayOf(startOf(run))]) : run.id);

function lasted(run) {
  if (run.status === 'running') return took(Date.now() - Date.parse(startOf(run)));
  if (!run.startedAt) return 'Not started';
  const ms = run.durationMs ?? Date.parse(run.finishedAt) - Date.parse(run.startedAt);
  return Number.isFinite(ms) ? took(ms) : 'Not known';
}

/** [colour class, icon, text], or null when there is nothing to explain. */
function reasonOf(run, job) {
  const { stopRung, stopReason, skipReason } = run.meta ?? {};
  switch (stateOf(run)) {
    case 'stopping': return ['w', 'pause', stopRung === 'SIGTERM' || stopRung === 'SIGKILL'
      ? 'It did not stop in time, so it is being ended now.'
      : 'It finishes its step, then stops. If it does not, “Stop now” ends it at once.'];
    case 'queued': return ['', 'pause', `It waits for a free place.${job?.params?._beadId ? ' LaunchBox runs one bead at a time in each project.' : ''}`];
    case 'fail': return ['b', 'fail', run.exitCode == null ? 'It failed and gave no exit code.' : `It ended with exit code ${run.exitCode}.`];
    case 'timeout': return ['b', 'fail', job?.timeoutMin ? `It ran for ${plural(job.timeoutMin, 'minute')}, its limit.` : 'It ran longer than its limit.'];
    case 'killed': return ['', 'fail', run.startedAt ? 'It was stopped at once.' : 'It was stopped before it started.'];
    case 'stopped': return ['', 'fail', stopRung === 'dequeued' ? 'It was cancelled before it started.'
      : `It was asked to stop${stopReason && stopReason !== 'stop requested' ? ` (${stopReason})` : ''}, and it did. That is not a failure.`];
    case 'skipped': return ['', 'fail', skipReason ?? 'It was not started. LaunchBox noted no reason.'];
    case 'handed_back': return ['w', 'back', 'It ended without saying that the work is done.'];
    case 'stranded': return ['w', 'fail', 'The run ended, but its bead is still marked as in progress.'];
    default: return null;
  }
}

// ---- what outlives a visit ----------------------------------------------------
// The last good answers, so coming back shows them at once, and what the owner chose.
const seen = { runs: null, job: null, jobs: new Map(), extensions: new Map() };
const pick = { filter: 'all', q: '', job: null, id: null };
let far = null; // {id, run}: the open run, when it is older than the list; run is null when it is gone
let log = null; // {id, text, error, final} of the open run
let follow = true;
let armed = null; // the run whose "Stop now" was tapped once
const busy = new Map(); // run id -> the action that waits for its answer

const jobOf = (run) => seen.jobs.get(run.jobId) ?? null;
const listed = () => (seen.job === pick.job ? seen.runs : null);
const known = () => [...(listed() ?? []), ...(far?.run ? [far.run] : [])];
const openRun = () => known().find((r) => r.id === pick.id) ?? null;
const addressOf = (id) => `#runs${id ? `/${enc(id)}` : ''}${pick.job ? `?job=${enc(pick.job)}` : ''}`;
const hasLog = (run) => run.status !== 'queued' && run.status !== 'skipped' && !!run.startedAt;

// ---- markup -------------------------------------------------------------------
const FRAME = `<div class="split"><div class="list"><div class="lh"><div class="top"><h1 style="font-size:var(--t-pane)">Runs</h1></div>
<input class="in" type="search" placeholder="Find a run" aria-label="Find a run"><div id="r-only"></div><div id="r-filter"></div></div><div class="ls"></div></div><div class="pane"></div></div>`;

const bars = '<div class="sk" style="margin-top:14px;width:70%"></div><div class="sk" style="margin-top:14px;width:45%"></div>'.repeat(3);
const none = (title, more, button = '') => `<div class="none"><b>${title}</b>${more}${button}</div>`;
const again = btn('reload', 'Try again');

const filterHtml = () => `<div class="seg" role="group" aria-label="Show">${FILTERS.map(([key, name]) => (
  `<button type="button" data-act="filter" data-v="${key}" aria-pressed="${key === pick.filter}">${name}</button>`)).join('')}</div>`;

const onlyHtml = () => (pick.job
  ? `<p class="dim small" style="margin-top:8px">Only ${esc(seen.jobs.get(pick.job)?.name ?? 'one job')}. <a href="#runs">Show all runs</a></p>` : '');

function rowsHtml(runs) {
  const q = pick.q.trim().toLowerCase();
  const groups = new Map();
  const byStart = [...runs].sort((a, b) => Date.parse(startOf(b)) - Date.parse(startOf(a)));
  for (const run of byStart) {
    const job = jobOf(run);
    const n = nameOf(run, job);
    if (pick.filter !== 'all' && filterOf(run) !== pick.filter) continue;
    if (!`${n.name} ${n.project} ${n.bead ?? ''}`.toLowerCase().includes(q)) continue;
    const key = groupKey(run, job);
    if (groups.has(key)) groups.get(key).tries++;
    else groups.set(key, { key, run, n, tries: 1 });
  }
  if (!groups.size) return runs.length ? none('No run matches', 'Try another word or filter.') : none('Nothing has run yet', 'A run shows up here as soon as it starts.');
  const open = openRun();
  const openKey = open && groupKey(open, jobOf(open));
  const all = [...groups.values()];
  let head = null;
  return [...all.filter((g) => isLive(g.run)), ...all.filter((g) => !isLive(g.run))].map(({ key, run, n, tries }) => {
    const day = isLive(run) ? 'Now' : dayOf(startOf(run));
    const [word, cls] = labelOf(stateOf(run));
    const top = day === head ? '' : `<div class="grp">${day}</div>`;
    head = day;
    // The id is the bead's and not the run's: a new try keeps the focus on the row.
    return `${top}<button type="button" class="item" id="${esc(`r-${key}`)}" data-act="run" data-v="${esc(run.id)}"${key === openKey ? ' aria-current="true"' : ''}><span class="dot ${cls}"></span><span style="min-width:0"><b class="cut">${esc(n.name)}</b><small class="cut">${
      esc([n.bead, n.project, tries > 1 ? `${tries} tries` : ''].filter(Boolean).join(', '))}</small></span><span class="r"><span class="st ${cls}">${word}</span><br><span class="mono">${hm(startOf(run))}</span></span></button>`;
  }).join('');
}

function writer(act, run, text, cls = '') {
  const now = busy.get(run.id);
  if (!now) return btn(act, text, { cls, data: { v: run.id }, writes: true });
  // Without data-mutating: the sweep in main.js would switch it on again.
  return `<button type="button" class="${`btn ${now === act ? 'wait ' : ''}${cls}`.trim()}" disabled>${now === act ? 'One moment…' : text}</button>`;
}

/** A bead runs again only from its newest run, and only when that run gave the bead back. */
function canRunAgain(run, job) {
  if (!job || isLive(run)) return false;
  if (!job.params?._beadId) return true;
  const newest = known().filter((r) => r.jobId === run.jobId).reduce((a, b) => (Date.parse(b.createdAt) > Date.parse(a.createdAt) ? b : a));
  return newest.id === run.id && (run.beadOutcome === 'handed-back' || ['stopped', 'killed'].includes(run.status));
}

function actsHtml(run, job) {
  if (job?.params?._kind === 'triage' && !isLive(run)) return ''; // the server refuses both
  const out = [];
  if (run.status === 'running') {
    out.push(stateOf(run) === 'stopping' ? '<button type="button" class="btn" disabled>Stopping…</button>' : writer('stop', run, 'Stop after this step'));
    out.push(armed === run.id ? writer('kill', run, 'Stop now, lose this step', 'bad armed') : writer('kill', run, 'Stop now', 'bad quiet'));
  }
  if (run.status === 'queued') out.push(writer('cancel', run, 'Cancel'));
  if (job?.params?._kind !== 'triage') {
    for (const a of seen.extensions.get(job?.type)?.runActions ?? []) {
      if (!a.requiresRunMeta || run.meta?.[a.requiresRunMeta]) out.push(btn('ext', esc(a.label), { data: { v: a.id }, writes: true }));
    }
  }
  if (canRunAgain(run, job)) out.push(writer('again', run, 'Run again', run.status === 'ok' && filterOf(run) === 'ok' ? '' : 'pri'));
  return out.join('');
}

function headHtml(run, job, narrow) {
  const n = nameOf(run, job);
  const back = narrow ? `<a class="btn quiet sm" data-act="back" href="${esc(addressOf(null))}" style="margin:0 0 12px -11px">${ic('back')}All runs</a>` : '';
  const sub = n.bead ? `<span class="mono">${esc(n.bead)}</span>${n.project ? ` in ${esc(n.project)}` : ''}` : esc(n.project);
  return `${back}<div class="ph"><div><h2 tabindex="-1">${esc(n.name)}</h2><p>${sub}</p></div><div class="acts">${actsHtml(run, job)}</div></div>`;
}

function factsHtml(run) {
  const [word, cls] = labelOf(stateOf(run));
  const fact = (name, value, c = '') => `<div><dt>${name}</dt><dd${c && ` class="${c}"`}>${value}</dd></div>`;
  return `<dl class="facts">${fact('Status', word, `st ${cls}`)}${fact(run.startedAt ? 'Started' : 'Asked for', upper(mid(startOf(run))), 'mono')}${
    fact(run.status === 'running' ? 'So far' : 'Took', lasted(run), 'mono')}${fact('Started by', esc(BY[run.trigger] ?? triggerLabel(run.trigger)))}</dl>`;
}

function whyHtml(run, job) {
  const why = reasonOf(run, job);
  return why ? `<div class="why ${why[0]}">${ic(why[1])}<span>${esc(why[2])}</span></div>` : '';
}

function triesHtml(run, job) {
  const key = groupKey(run, job);
  const tries = known().filter((r) => groupKey(r, jobOf(r)) === key);
  if (tries.length < 2) return '';
  return `<div class="sect"><h3>${tries.length} tries</h3></div><ul class="panel tries">${tries.map((r) => {
    const [word, cls] = labelOf(stateOf(r));
    return `<li><button type="button" data-act="run" data-v="${esc(r.id)}"${r.id === run.id ? ' aria-current="true"' : ''}><span class="dot ${cls}"></span><span class="mono">${hm(startOf(r))}</span><span class="st ${cls}">${word}</span><span class="mono dim">${lasted(r)}</span></button></li>`;
  }).join('')}</ul>`;
}

const logHeadHtml = (run) => `<div class="sect"><h3>Log</h3>${run.status !== 'running' || !log?.text ? ''
  : follow ? '<span class="push">Follows the run</span>' : btn('follow', 'Follow the run', { cls: 'quiet sm push' })}</div>`;

/** What stands in the place of a log, or null when there is one. */
function noLogHtml(run) {
  const line = (s) => `<p class="dim">${s}</p>`;
  if (run.status === 'queued') return line('It has not started, so there is no log yet.');
  if (!hasLog(run)) return line('It did not start, so there is no log.');
  if (log?.text) return null;
  if (log?.error != null) return line(`The log could not be read. ${esc(log.error)}`);
  if (log?.text == null) return `${line('Reading the log…')}<div aria-hidden="true">${bars}</div>`;
  return line(run.status === 'running' ? 'It has not written anything yet.' : 'The log is empty, or its file is gone.');
}

// ---- the log ------------------------------------------------------------------
const BAD_LINE = /error|exit code [1-9]|stopped:|not ok/;
const linesOf = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
let shown = { pre: null, text: '', left: 0 };

function addLines(pre, lines) {
  const all = document.createDocumentFragment();
  for (const line of lines) {
    const node = document.createElement('span');
    if (BAD_LINE.test(line)) node.className = 'e';
    node.textContent = line;
    all.append(node);
  }
  pre.append(all);
}

/** A log that only grew gets its new lines; the old ones, and a selection in them, stay. */
function fillLog(pre, text) {
  if (shown.pre === pre && shown.text === text) return;
  if (shown.pre === pre && text.startsWith(shown.text)) {
    const from = shown.text.lastIndexOf('\n') + 1;
    if (from < shown.text.length) pre.lastChild.remove(); // it was half a line
    addLines(pre, linesOf(text.slice(from)));
    shown.text = text;
  } else {
    const lines = linesOf(text);
    const left = Math.max(0, lines.length - MAX_LINES);
    pre.textContent = '';
    addLines(pre, lines.slice(left));
    shown = { pre, text, left };
  }
}

const toEnd = (pre) => { pre.scrollTop = pre.scrollHeight; };

function drawLog(host, run) {
  const instead = noLogHtml(run);
  const fresh = put(host, instead ?? '<pre class="log" id="log" tabindex="0" aria-label="Log"></pre><p class="dim small" style="margin-top:8px;overflow-wrap:anywhere"></p>');
  if (instead !== null) return;
  const pre = $('#log', host);
  fillLog(pre, log.text);
  const { left } = shown;
  const note = [
    left ? `The first ${left === 1 ? 'line is' : `${left} lines are`} left out.` : '', run.logPath ? `The whole log is in ${run.logPath}` : '',
  ].filter(Boolean).join(' ');
  if (pre.nextSibling.textContent !== note) pre.nextSibling.textContent = note;
  if (fresh || (follow && run.status === 'running')) toEnd(pre);
}

// ---- the page -----------------------------------------------------------------
/** The address says what is open. A filter in it is a fresh question, so the search starts empty. */
function takeAddress(id, query) {
  const job = query.get('job') || null;
  const status = query.get('status');
  const want = query.get('filter') ?? (status && (OLD_FILTER[status] ?? status));
  if (FILTERS.some(([key]) => key === want)) Object.assign(pick, { filter: want, q: '' });
  else if (job && job !== pick.job) Object.assign(pick, { filter: 'all', q: '' });
  pick.job = job;
  if (id !== pick.id) { log = null; follow = true; armed = null; }
  pick.id = id;
}

export default function runs({ id, query }, host) {
  const before = pick.id;
  takeAddress(id, query);
  // Another run in the same page: the list, its scroll and the focus stay.
  const stays = !!host.firstElementChild?.matches('.split');
  if (!stays) host.innerHTML = FRAME;
  const root = host.firstElementChild;
  const [list, rows, pane, box] = ['.list', '.ls', '.pane', 'input[type=search]'].map((s) => $(s, root));
  if (box.value !== pick.q) box.value = pick.q;
  const small = window.matchMedia?.(NARROW);

  let gone = false;
  let reading = null; // the read of the list that is under way
  let old = false; // something was done here since it began: its answer is of no use
  let readingLog = null;
  let failed = null; // {why}: the last read of the list failed

  // ---- drawing ----
  function drawPane(narrow) {
    const run = openRun();
    if (run) {
      // The same for every run, so going from try to try keeps the focus in their list.
      put(pane, '<div class="in-pane"><div id="r-head"></div><div id="r-facts"></div><div id="r-why"></div><div id="r-tries"></div><div id="r-logh"></div><div id="r-log"></div></div>');
      const job = jobOf(run);
      const slot = (name, html) => put($(`#r-${name}`, pane), html);
      slot('head', headHtml(run, job, narrow));
      slot('facts', factsHtml(run));
      slot('why', whyHtml(run, job));
      slot('tries', triesHtml(run, job));
      slot('logh', logHeadHtml(run));
      drawLog($('#r-log', pane), run);
      return;
    }
    const back = narrow ? `<a class="btn" data-act="back" href="${esc(addressOf(null))}">All runs</a>` : '';
    put(pane, !pick.id ? none('Pick a run', 'Its log opens here.')
      : far?.id === pick.id ? none('This run is not here', 'It is older than LaunchBox keeps, or the address is wrong.', back)
        : failed ? none('This run could not be read', esc(failed.why), again + back)
          : `<div class="in-pane"><p class="dim">Reading the run…</p><div aria-hidden="true">${bars}</div></div>`);
  }

  function draw() {
    const narrow = !!small?.matches;
    const had = root.contains(document.activeElement) ? document.activeElement : null;
    const inPane = !!had && pane.contains(had);
    const all = listed();
    put($('#r-filter', root), filterHtml());
    put($('#r-only', root), onlyHtml());
    rows.toggleAttribute('aria-busy', !all && !failed);
    if (!all && !failed) rows.setAttribute('aria-busy', 'true');
    put(rows, all ? rowsHtml(all) : failed ? none('The runs could not be read', esc(failed.why), again)
      : `<div style="padding:14px 10px"><p class="dim">Reading the runs…</p><div aria-hidden="true">${bars}</div></div>`);
    drawPane(narrow);
    list.hidden = narrow && !!pick.id;
    pane.hidden = narrow && !pick.id;
    root.style.gridTemplateColumns = narrow ? 'minmax(0,1fr)' : '';
    // What had the focus is gone: stay close to it, or the keyboard starts at the top again.
    if (had && !root.contains(document.activeElement)) {
      (inPane ? $('.ph h2', pane) : $('.item[aria-current]', rows) ?? box)?.focus({ preventScroll: true });
    }
  }

  // ---- reading ----
  async function read() {
    let got = null;
    let error = null;
    do {
      old = false;
      try {
        const job = pick.job ? `&job=${enc(pick.job)}` : '';
        const [r, j, e] = await Promise.all([api('GET', `/api/runs?limit=${LIMIT}${job}`), api('GET', '/api/jobs'), api('GET', '/api/extensions')]);
        got = { runs: r.runs, jobs: j.jobs, extensions: e.extensions };
        // An address may name a run that is older than the list, or of another job.
        const { id: want } = pick;
        const have = far?.id === want ? far : null;
        if (!want || got.runs.some((x) => x.id === want)) got.far = null;
        else if (have && !(have.run && isLive(have.run))) got.far = have;
        else got.far = { id: want, run: (await api('GET', `/api/runs?limit=${FAR}`)).runs.find((x) => x.id === want) ?? null };
        error = null;
      } catch (err) { error = err; }
    } while (old && !gone);
    if (gone) return; // the page belongs to somebody else now
    if (error) {
      const why = failureToast(error) ?? ''; // null while the banner says it already
      if (why && why !== failed?.why && listed()) say(why, 'err');
      failed = { why };
      // The last answer stands still: a clock that runs on would say that the run does too.
      if (!listed()) draw();
      return;
    }
    failed = null;
    Object.assign(seen, {
      runs: got.runs, job: pick.job, jobs: new Map(got.jobs.map((x) => [x.id, x])), extensions: new Map(got.extensions.map((x) => [x.id, x])),
    });
    far = got.far;
    draw();
    await loadLog();
  }

  // A slow answer is not asked for twice.
  function load() {
    if (!gone) reading ??= read().finally(() => { reading = null; });
    return reading;
  }

  async function readLog() {
    const run = openRun();
    if (!run || !hasLog(run) || (log?.id === run.id && log.final)) return;
    const mine = log?.id === run.id ? log : (log = { id: run.id, text: null, error: null, final: false });
    const ended = !isLive(run) && !(Date.now() - Date.parse(run.finishedAt) < LATE_MS);
    let next;
    try {
      const text = await api('GET', `/api/runs/${enc(run.id)}/log`);
      // api() reads JSON, and a log can be JSON too.
      next = { text: text == null ? '' : typeof text === 'string' ? text : JSON.stringify(text), error: null, final: ended };
    } catch (err) { next = { error: failureToast(err) ?? '' }; }
    if (gone || log !== mine) return; // another run is open now
    Object.assign(mine, next);
    draw();
  }

  function loadLog() {
    if (!gone) readingLog ??= readLog().finally(() => { readingLog = null; });
    return readingLog;
  }

  // ---- what a control does ----
  const WRITES = {
    stop: { send: (run) => api('POST', `/api/runs/${enc(run.id)}/stop`), done: 'It finishes its step, then stops.' },
    kill: { send: (run) => api('POST', `/api/runs/${enc(run.id)}/kill`), done: 'Stopped.' },
    cancel: { send: (run) => api('POST', `/api/runs/${enc(run.id)}/stop`), done: 'Cancelled.' },
    again: {
      async send(run) {
        const next = await api('POST', `/api/jobs/${enc(run.jobId)}/run`, { runId: run.id });
        // A start that a guard refused is answered with a run too, one that never ran.
        if (next?.status === 'skipped') throw new Error(`It did not start: ${next.meta?.skipReason ?? 'it is running already'}`);
        return next;
      },
      done: 'It runs again.',
    },
  };

  async function write(act, run) {
    if (busy.has(run.id)) return;
    busy.set(run.id, act);
    armed = null;
    draw();
    let next = null;
    try {
      next = await WRITES[act].send(run);
      say(WRITES[act].done);
    } catch (err) {
      const why = failureToast(err);
      if (why) say(why, 'err');
    }
    busy.delete(run.id);
    if (gone) return;
    if (act === 'again' && next?.id) { location.hash = addressOf(next.id); return; }
    old = !!reading;
    draw();
    await load();
    // The button was off while it waited, so it lost the focus to the name of the run.
    if (!gone && document.activeElement === $('.ph h2', pane)) $(`.ph [data-act="${act}"]:not(:disabled)`, pane)?.focus({ preventScroll: true });
  }

  let opening = false; // a double click must not open two windows
  async function extension(actionId) {
    const { id: runId } = pick;
    if (opening) return;
    opening = true;
    try {
      await api('POST', `/api/runs/${enc(runId)}/actions/${enc(actionId)}`);
      say(actionId === 'resume' ? 'Opened in Terminal.' : 'Done.');
    } catch (err) {
      const why = failureToast(err);
      if (why) say(why, 'err');
    }
    opening = false;
  }

  function onClick(ev) {
    const node = ev.target.closest('[data-act]');
    if (!node || node.disabled) return;
    const { act, v } = node.dataset;
    if (act === 'run') location.hash = addressOf(v);
    else if (act === 'filter') { pick.filter = v; draw(); }
    else if (act === 'reload') load();
    else if (act === 'ext') extension(v);
    else if (act === 'follow') {
      follow = true;
      draw();
      $('#log', pane).focus({ preventScroll: true });
    } else if (act === 'kill' && armed !== v) { armed = v; draw(); }
    else if (WRITES[act]) write(act, openRun());
  }

  function onInput(ev) {
    if (ev.target !== box) return;
    pick.q = box.value;
    draw();
  }

  function onScroll(ev) {
    const pre = ev.target;
    if (pre.id !== 'log') return;
    const end = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 30;
    if (end === follow) return;
    follow = end;
    put($('#r-logh', pane), logHeadHtml(openRun()));
  }

  const listeners = [[root, 'click', onClick], [root, 'input', onInput], [root, 'scroll', onScroll]];
  for (const [node, name, fn] of listeners) node.addEventListener(name, fn, name === 'scroll'); // a scroll does not bubble
  small?.addEventListener('change', draw);

  draw();
  if (before !== id) pane.scrollTop = 0;
  if (stays && small?.matches && before !== id) {
    // One of the two is hidden now, and the focus was in it.
    const row = $$('.item', rows).find((n) => n.dataset.v === before) ?? $('.item', rows);
    (id ? $('[data-act="back"]', pane) : row)?.focus({ preventScroll: true });
  }
  load();
  loadLog();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    clearInterval(timer);
    small?.removeEventListener('change', draw);
    for (const [node, name, fn] of listeners) node.removeEventListener(name, fn, name === 'scroll');
  };
}
