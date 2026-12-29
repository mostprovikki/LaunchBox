// Search or do: what Cmd+K and the search button open (docs/design/v3/mock.js, cmds). One
// list of pages, actions, jobs, projects, runs and sessions; each word that is typed must
// be in the name or the kind.
import { api, failureToast } from '../v2/api.js';
import { beadRunStateKey } from '../v2/state-vocab.js';
import { sessionTitle } from '../v2/pages/sessions-logic.js';
import { PAGES, offReason } from './chrome.js';
import { openAdd, openBurst, openFrame, openWeek } from './dialogs.js';
import { $, esc, mid, put, say } from './ui.js';

const MAX = 40;
const enc = encodeURIComponent;
const READS = { jobs: '/api/jobs', projects: '/api/projects', runs: '/api/runs?limit=30', sessions: '/api/sessions', pause: '/api/pause' };
// The words of the Runs page, inside a sentence.
const STATE = {
  ok: 'finished', fail: 'failed', timeout: 'timed out', killed: 'stopped at once', stopped: 'stopped', skipped: 'did not run',
  running: 'running', queued: 'waiting', stopping: 'stopping', handed_back: 'handed back', stranded: 'stuck',
};
const stateOf = (run) => { const key = beadRunStateKey(run); return STATE[key === 'ok' && run.beadOutcome === 'stranded' ? 'stranded' : key] ?? 'unknown'; };

const seen = {}; // the last answers, so the list is full as soon as it opens
let open = null; // the frame, while it is open

const go = (hash) => () => { location.hash = hash; $('#main')?.focus({ preventScroll: true }); };

// Pausing and the look belong to the frame of the page, so its own controls are used.
const press = (selector) => $(selector)?.click();
function inMenu(selector, act = (node) => node.click()) {
  if (!$('.menu')) press('.state-btn');
  const node = $(`.menu ${selector}`);
  if (node) act(node);
}

/** A write is not tried while LaunchBox does not answer. */
const writes = (fn) => () => { const off = offReason(); if (off) say(off, 'err'); else return fn(); };

async function runJob(job) {
  try {
    const run = await api('POST', `/api/jobs/${enc(job.id)}/run`, {});
    const why = run?.meta?.skipReason;
    if (run?.status !== 'skipped') say(run?.status === 'queued' ? `${job.name} waits for a free place.` : `${job.name} runs now.`);
    else if (/^paused\b/.test(why ?? '')) say(`LaunchBox is paused, so ${job.name} did not start.`, 'err');
    else say(why ? `It did not start: ${why}` : `${job.name} is running already.`, 'err');
  } catch (err) {
    const why = err.code === 'unreachable' ? 'LaunchBox did not answer, so it is not known if this was started. Look again before you repeat it.' : failureToast(err);
    if (why) say(why, 'err');
  }
}

/** [name, kind, what it does]. A name comes as it is and is escaped where it is drawn. */
function commands() {
  const { jobs = [], projects = [], runs = [], sessions = [] } = seen;
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const nameOf = (job) => job?.params?._beadTitle ?? job?.name ?? 'A deleted job';
  const paused = !!seen.pause && seen.pause.mode !== 'off';
  // A job LaunchBox made is started by the rules of its bead, so it has no Run here.
  const isMade = (job) => !!job.params?._beadId || job.params?._kind === 'triage';
  const other = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  return [
    ...PAGES.map(([key, label]) => [`Go to ${label}`, 'Page', go(`#${key}`)]),
    ...(paused ? [['Resume', 'Control', writes(() => inMenu('[data-act="resume"]'))]] : [
      ['Pause', 'Control', writes(() => inMenu('[data-v="soft"]'))],
      // It costs every run its step, so Enter only leads to the button that says so.
      ['Stop everything now', 'Control', writes(() => inMenu('[data-v="hard"]', (node) => node.focus()))],
      ['Plan a burst', 'Control', writes(openBurst)]]),
    ['Plan this week', 'Jobs', writes(openWeek)], ['New job', 'Jobs', go('#jobs/new')], ['Add a project', 'Projects', writes(openAdd)],
    [`Switch to ${other}`, 'Look', () => press('#side [data-act="theme"]')],
    ...jobs.filter((j) => !isMade(j)).flatMap((j) => [[`Run ${j.name}`, 'Job', writes(() => runJob(j))], [j.name, 'Job', go(`#jobs/${enc(j.id)}`)]]),
    ...projects.map((p) => [p.name, 'Project', go(`#projects/${enc(p.id)}`)]),
    ...jobs.filter(isMade).map((j) => [nameOf(j), j.params._beadId ? 'Bead' : 'Job', go(`#jobs/${enc(j.id)}`)]),
    ...runs.map((r) => [nameOf(byId.get(r.jobId)), `Run, ${stateOf(r)}, ${mid(r.startedAt ?? r.createdAt)}`, go(`#runs/${enc(r.id)}`)]),
    ...sessions.map((s) => [sessionTitle(s), 'Session', go(`#sessions/${enc(s.id)}`)]),
  ];
}

function find(q) {
  const wanted = q.toLowerCase().split(/\s+/).filter(Boolean);
  return commands().filter(([name, kind]) => { const all = `${name} ${kind}`.toLowerCase(); return wanted.every((w) => all.includes(w)); });
}

/** Open it, or close it when it is open. While another dialog is open it does nothing. */
export function openPalette() {
  if (open) { open.close(); return; }
  let found = [];
  let at = 0;
  let missing = false;
  const frame = openFrame({
    label: 'Search or do',
    cls: 'pal',
    html: '<input placeholder="Search, or type what to do" aria-label="Search or do" role="combobox" aria-expanded="true" aria-controls="pl" aria-autocomplete="list" autocomplete="off" spellcheck="false"><ul id="pl" role="listbox" aria-label="What was found"></ul><div id="pl-note" role="status"></div>',
    onKey(ev) {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') { ev.preventDefault(); draw(at + (ev.key === 'ArrowDown' ? 1 : -1)); }
      // Without preventDefault the same Enter would press what gets the focus next.
      if (ev.key === 'Enter') { ev.preventDefault(); run(found[at]); }
    },
    onClose() { open = null; },
  });
  if (!frame) return;
  open = frame;
  const { node } = frame;
  const input = $('input', node);

  function draw(next) {
    at = Math.max(0, Math.min(next, Math.min(found.length, MAX) - 1));
    put($('#pl', node), found.slice(0, MAX).map(([name, kind], i) => `<li id="po${i}" role="option" aria-selected="${i === at}" data-v="${i}"><span class="cut">${esc(name)}</span><span>${esc(kind)}</span></li>`).join(''));
    const notes = [!found.length && 'Nothing matches.', found.length > MAX && `${found.length - MAX} more. Type another word to see them.`,
      missing && 'LaunchBox did not answer everything, so something may be missing.'].filter(Boolean);
    put($('#pl-note', node), notes.length ? `<p class="dim small" style="padding:8px 20px 12px">${notes.join(' ')}</p>` : '');
    if (found.length) input.setAttribute('aria-activedescendant', `po${at}`); else input.removeAttribute('aria-activedescendant');
    $('[aria-selected="true"]', node)?.scrollIntoView?.({ block: 'nearest' });
  }

  function search() { found = find(input.value); draw(0); }

  /** More was read: the list grows, and what was chosen stays chosen. */
  function refresh() {
    if (open !== frame) return;
    const mine = found[at];
    found = find(input.value);
    draw(mine ? found.findIndex(([name, kind]) => name === mine[0] && kind === mine[1]) : 0);
  }

  function run(command) {
    if (!command) return;
    frame.close(); // first: the focus goes back, so a dialog that opens now knows where it came from
    command[2]();
  }

  input.addEventListener('input', search);
  node.addEventListener('click', (ev) => { const li = ev.target.closest('[role="option"]'); if (li) run(found[Number(li.dataset.v)]); });
  search();
  input.focus();
  for (const [key, path] of Object.entries(READS)) {
    api('GET', path).then((r) => { seen[key] = key === 'pause' ? r : r[key]; }, () => { missing = true; }).then(refresh);
  }
}
