// Projects: the list at the left, one project with its beads at the right
// (docs/design/v3/README.md, section 2). #projects is the list, #projects/<id> opens a
// project, #projects/<id>?show=graph (and v2's #graph?id=<id>) its bead graph.
//
// What to say and what is allowed in which state is projects-logic.js. Like Jobs, each
// part has its own slot, so a poll draws only what changed; the two folded parts are
// written once and stay as the reader left them.
//
// Activating is the owner's own decision and the server asks for Touch ID each time.
// Nothing here sends it but the one button of the card that says what it allows.
import { api, failureToast } from '../../v2/api.js';
import { shortBeadId } from '../../v2/pages/projects-logic.js';
import { openAdd, openBurst } from '../dialogs.js';
import { $, $$, btn, esc, ic, mid, plural, put, say } from '../ui.js';
import {
  activeText, allowed, bdProblem, beadGroups, factsOf, groupsOf, handedOf, lookedText, problemsOf, rowOf, rulesChanged, rulesWrong, runningOf, startsText,
  voteText, voteVerdict, whyNot,
} from './projects-logic.js';

const POLL_MS = 8000; // reading the beads starts bd, as in v2
const NARROW = '(max-width:940px)'; // where v3.css turns the side bar into icons

const enc = encodeURIComponent;
const v1 = (id) => `/api/projects/${enc(id)}`;
const v2 = (id) => `/api/v2/projects/${enc(id)}`;
const addressOf = (id) => `#projects/${enc(id)}`;
const graphOf = (id) => `${addressOf(id)}?show=graph`;

// ---- what outlives a visit ----------------------------------------------------
const seen = { list: null, bd: null };
const infos = new Map(); // project id -> what was read of it
const all = new Set(); // "project group" whose every bead is shown
const busy = new Map(); // "project act bead" -> true while it waits for its answer
let pick = { id: null, graph: false };
let ask = null; // {id, held}: the question before a project is removed; held: its beads that run

// `read`: an answer came, good or not. `beads` is the last good one.
const infoOf = (id) => {
  if (!infos.has(id)) infos.set(id, { read: false, beads: null, at: null, failed: null, editable: true, handed: [], running: [], triage: null, votes: null });
  return infos.get(id);
};
const projectOf = (id) => seen.list?.find((p) => p.id === id) ?? null;
const change = (id, patch) => { seen.list = seen.list?.map((p) => (p.id === id ? { ...p, ...patch } : p)) ?? null; };
const keyOf = (id, act, v = '') => `${id} ${act} ${v}`;

// ---- markup -------------------------------------------------------------------
const FRAME = `<div class="split" data-page="projects"><div class="list"><div class="lh"><div class="top"><h1 style="font-size:var(--t-pane)">Projects</h1>${btn('add', `${ic('plus')}Add`, { cls: 'sm' })}</div></div><div class="ls"></div></div><div class="pane"></div></div>`;

const fold = (key, title, more = '') => `<details class="fold panel" id="p-${key}"><summary>${title} <span class="dim" id="p-${key}-now"></span></summary><div><div id="p-${key}-in"></div>${more}</div></details>`;
const PROJECT = `<div class="in-pane"><div id="p-head"></div><div id="p-menu"></div><div id="p-ask" style="margin-top:18px"></div><div id="p-say"></div><div id="p-card"></div><div id="p-beads"></div>${
  fold('triage', 'Second look before a merge', '<div id="p-rules"></div><div id="p-rules-foot"></div><div id="p-votes"></div>')}${fold('config', 'How it runs here')}</div>`;
const GRAPH = '<div class="in-pane" style="max-width:none"><div id="p-head"></div><div id="p-graph" style="margin-top:18px"></div></div>';

const bars = '<div class="sk" style="margin-top:14px;width:70%"></div><div class="sk" style="margin-top:14px;width:45%"></div>'.repeat(3);
const none = (title, more, button = '') => `<div class="none"><b>${title}</b>${more}${button}</div>`;
const again = btn('reload', 'Try again');
const noProject = none('No project yet', '<span> A project is a folder with a git repo and beads in it.</span>',
  btn('add', 'Add a project', { cls: 'pri' }));

/** A button that writes. While it waits it has no data-mutating: the sweep in main.js would switch it on. */
function writer(id, act, text, { v = id, cls = '', touch = false } = {}) {
  if (!busy.has(keyOf(id, act, v))) return btn(act, text, { cls, data: { v }, writes: true });
  return `<button type="button" class="${`btn wait ${cls}`.trim()}" disabled>${touch ? 'Waiting for Touch ID…' : 'One moment…'}</button>`;
}

function problemHtml(x) {
  const [name, label] = x.act ?? [];
  const act = !x.act ? '' : name === 'settings' ? `<a class="btn sm" href="#settings">${label}</a>`
    : name === 'look' ? writer(pick.id, 'look', label, { cls: 'sm' }) : btn(name, label, { cls: 'sm' });
  return `<div class="why ${x.cls}" data-problem="${esc(x.key)}">${ic('fail')}<span><b>${esc(x.title)}</b> ${esc(x.text)}</span>${act}</div>`;
}

function listHtml(now) {
  return groupsOf(seen.list).map(([title, list]) => `<div class="grp">${title}</div>${list.map((p) => {
    const row = rowOf(p, now);
    return `<button type="button" class="item" data-act="project" data-v="${esc(p.id)}"${p.id === pick.id ? ' aria-current="true"' : ''}><span class="dot ${row.dot}"></span><span style="min-width:0"><b class="cut">${
      esc(p.name)}</b><small class="cut">${esc(row.note)}</small></span><span class="r mono">${row.count}</span></button>`;
  }).join('')}`).join('');
}

const backHtml = (href, text) => `<a class="btn quiet sm" data-act="back" href="${esc(href)}" style="margin:0 0 12px -11px">${ic('back')}${text}</a>`;

function headHtml(p, narrow, open, given = 0) {
  const back = pick.graph ? backHtml(addressOf(p.id), 'Its beads') : narrow ? backHtml('#projects', 'All projects') : '';
  const more = pick.graph ? '' : `<div class="acts">${allowed(p).give && given ? btn('burst', 'Plan a burst') : ''}<button type="button" class="btn" data-act="menu" aria-haspopup="dialog" aria-expanded="${open}" aria-label="More for ${esc(p.name)}">${ic('more')}</button></div>`;
  return `${back}<div class="ph"><div><h2 tabindex="-1">${esc(p.name)}</h2><p class="mono">${esc(p.path)}</p></div>${more}</div>`;
}

function menuHtml(p) {
  const can = allowed(p);
  const item = (act, title, small = '', { cls = '', writes = true } = {}) => `<button type="button" class="${`m ${cls}`.trim()}" data-act="${act}" data-v="${esc(p.id)}"${writes ? ' data-mutating' : ''}><b>${title}</b>${small && `<small>${small}</small>`}</button>`;
  return `<div class="menu" role="dialog" aria-label="More for ${esc(p.name)}">${[
    can.hold && item('hold', 'Hold', 'Nothing new starts here until you lift it'),
    can.pause && item('pause', 'Pause', 'LaunchBox stops looking at its beads'),
    item('phone', p.phoneMayUnhold ? 'Only this Mac may lift a hold' : 'The phone may lift a hold', p.phoneMayUnhold ? 'Now the phone may, too' : 'Turning it on asks for Touch ID'),
    item('look', 'Look for new beads now', can.give ? 'A bead you gave may start at once' : ''),
    item('graph', 'See how the beads depend on each other', '', { writes: false }),
    item('remove', 'Remove from LaunchBox…', 'Its files and beads stay', { cls: 'bad' }),
  ].filter(Boolean).join('')}</div>`;
}

function askHtml(p) {
  if (ask?.id !== p.id) return '';
  const { held } = ask;
  const text = held
    ? `<b>A run still works on ${esc(held.join(', ') || 'a bead')}.</b> If you remove ${esc(p.name)} now, the run goes on, but LaunchBox does not follow its bead any more.`
    : `<b>Remove ${esc(p.name)} from LaunchBox?</b> Its files and beads stay. The runs of its beads and their logs are deleted.`;
  return `<div class="why b" role="alertdialog" aria-label="Remove ${esc(p.name)}?">${ic('fail')}<span>${text}</span><div class="acts">${
    writer(p.id, 'remove-sure', held ? 'Remove it anyway' : 'Remove it', { cls: 'bad sm', touch: true })}${btn('keep', 'Keep it', { cls: 'quiet sm' })}</div></div>`;
}

function sayHtml(p, info, now) {
  const problems = problemsOf({ project: p, bd: seen.bd, failed: info.failed, readAt: info.at, now }).map(problemHtml).join('');
  const hold = !allowed(p).lift ? '' : `<div class="why w" id="p-hold">${ic('pause')}<span><b>On hold since ${esc(mid(p.heldAt, now))}.</b> Nothing new starts here. ${
    p.phoneMayUnhold ? 'You can lift it here or on the phone.' : 'It is lifted here, with Touch ID.'}</span>${writer(p.id, 'lift', 'Lift hold', { cls: 'sm', touch: !p.phoneMayUnhold })}</div>`;
  return problems || hold ? `<div style="height:18px"></div>${problems}${hold}` : '';
}

const factsHtml = (facts, style = '') => `<dl class="facts"${style && ` style="${style}"`}>${facts.map(([label, value, code]) => `<div><dt>${label}</dt><dd${code ? ' class="mono"' : ''}>${esc(value)}</dd></div>`).join('')}</dl>`;

/** What activating allows, before Touch ID asks. Resuming is the same decision: it takes the file as it is now. */
function cardHtml(p, info, given, now) {
  const { activate } = allowed(p);
  if (!activate) return '';
  const first = activate === 'first';
  const line = (text) => `<li>${ic('check')}<span>${text}</span></li>`;
  const starts = startsText(given, p.config?.maxConcurrent);
  // A file that is not valid says nothing about what is allowed.
  const facts = p.configErrors?.length ? '' : factsHtml(factsOf(p, now).filter(([label]) => label !== 'Last looked'), 'margin:14px 0');
  return `<div class="panel act-card"><h3>${first ? 'Let LaunchBox work here by itself?' : 'Let LaunchBox work here again?'}</h3><ul>${
    line('It works on the beads you give it, while you are away.')}${line('Each bead gets its own branch. Nothing reaches main without you.')}${
    line('It keeps to the budget you set in Settings.')}${starts ? line(starts) : ''}</ul>${facts}<p class="dim small" style="margin:0 0 14px">Touch ID shows these values once more, as .scheduler.json has them now.</p>${
    writer(p.id, 'activate', first ? 'Activate with Touch ID' : 'Resume with Touch ID', { cls: 'pri', touch: true })}</div>`;
}

function rowHtml(p, row) {
  const id = esc(row.id);
  const button = {
    answer: () => `<a class="btn sm" href="#today">${row.why ? 'Open' : 'Answer'}</a>`,
    watch: () => `<a class="btn sm" href="#runs/${esc(enc(row.runId))}">Watch</a>`,
    give: () => writer(p.id, 'give', 'Give to LaunchBox', { v: row.id, cls: 'sm', touch: true }),
    'take-back': () => writer(p.id, 'take-back', 'Take back', { v: row.id, cls: 'sm quiet' }),
  }[row.act];
  return `<div class="bead" data-bead="${id}"><span class="mono cut">${esc(shortBeadId(row.id))}</span><span style="min-width:0;overflow-wrap:anywhere">${esc(row.title)}${
    row.why ? `<small>${esc(row.why)}</small>` : ''}</span>${button ? button() : '<span></span>'}</div>`;
}

function beadsHtml(p, info, groups) {
  if (!info.read) return `<p class="dim" style="margin-top:22px">Reading the beads…</p><div aria-hidden="true">${bars}</div>`;
  const html = groups.map((g) => {
    const key = `${p.id} ${g.key}`;
    const rows = all.has(key) ? g.rows : g.rows.slice(0, g.max);
    const more = g.rows.length - rows.length;
    return `<div class="gh"><h3>${g.title}</h3><span class="mono dim">${g.rows.length}</span>${g.note && `<span class="dim">${g.note}</span>`}</div><div class="panel beads">${
      rows.map((row) => rowHtml(p, row)).join('')}${more ? btn('more', `Show ${more} more`, { cls: 'quiet sm', data: { v: key } }) : ''}</div>`;
  }).join('');
  if (!info.beads) return html; // the problem above says why there are no others
  const empty = html ? '' : '<div class="none"><b>No bead is ready</b><span> New beads show up by themselves.</span></div>';
  return `${html}${empty}<p class="dim small" style="margin-top:14px">Beads that wait for another bead are not listed here. <a href="${esc(graphOf(p.id))}">See how the beads depend on each other</a></p>`;
}

function triageHtml(p, t) {
  if (!t) return '<p class="dim">LaunchBox could not read this. It tries again by itself.</p>';
  const waits = busy.has(keyOf(p.id, 'triage', 'shadow')) || busy.has(keyOf(p.id, 'triage', 'off'));
  const modes = [['off', 'Off'], ['shadow', 'Vote only']].map(([mode, label]) => `<button type="button" data-act="triage" data-v="${mode}" aria-pressed="${t.mode === mode}"${waits ? ' disabled' : ' data-mutating'}>${label}</button>`);
  const small = waits ? 'Waiting for Touch ID…' : t.mode === 'off' ? '' : `${Number(t.shadowResults)} of ${Number(t.shadowNeeded)} votes so far`;
  return `<p class="dim">Claude reads each finished branch and says if you need to look closer. It never merges.</p><div class="acts" style="margin-top:12px"><div class="seg" role="group" aria-label="Second look">${
    modes.join('')}</div>${small && `<span class="dim small">${small}</span>`}</div>`;
}

const MODELS = [['', 'The usual one'], ['opus', 'Opus'], ['sonnet', 'Sonnet'], ['haiku', 'Haiku']];

/** What always goes to the reader. The id is in it, so what was typed for one project never stays for the next. */
function rulesHtml(p, t) {
  const limit = (key, label) => `<label class="f"><span>${label}</span><input class="in mono" type="number" min="1" data-rule="${key}" value="${esc(t[key] ?? '')}" placeholder="${esc(t.defaults?.[key] ?? '')}"></label>`;
  return `<div class="form" role="group" aria-label="What always goes to you" data-project="${esc(p.id)}"><label class="f"><span>Always goes to you</span><textarea class="ta mono" rows="3" data-rule="alwaysReview" placeholder="db" spellcheck="false">
${esc((t.alwaysReview ?? []).join('\n'))}</textarea><small>One pattern on each line. A name without a slash is that file or folder anywhere (db, approval.js). A path starts at the top of the repo (lib/auth). * stays inside one folder, ** goes through folders. All that is under a match counts too. Capital letters make no difference.</small></label><div id="p-matches"></div><div class="g2">${
    limit('maxFiles', 'More files than')}${limit('maxLines', 'More lines than')}<label class="f"><span>Claude model</span><select class="sel" data-rule="model">${
    MODELS.map(([v, label]) => `<option value="${v}"${v === (t.model ?? '') ? ' selected' : ''}>${label}</option>`).join('')}</select></label></div></div>`;
}

/** What the last save matched: a pattern that matches nothing is most often a typing mistake. */
const matchesHtml = (list) => (!list?.length ? '' : `<ul class="small">${list.map((m) => `<li${m.count ? ' class="dim"' : ' class="err"'}><span class="mono">${esc(m.pattern)}</span> matches ${m.count ? plural(Number(m.count), 'file') : 'no file'}</li>`).join('')}</ul>`);

function votesHtml(votes) {
  const read = (text) => `<div class="acts" style="margin-top:14px">${btn('votes', text, { cls: 'quiet sm' })}</div>`;
  if (!votes) return read('Show the last votes');
  if (votes.wait) return '<p class="dim small" style="margin-top:14px">Reading the votes…</p>';
  if (!votes.rows) return `<p class="dim small" style="margin-top:14px">The votes could not be read. ${esc(votes.why)}</p>${read('Try again')}`;
  if (!votes.rows.length) return `<p class="dim small" style="margin-top:14px">No vote yet.</p>${read('Read them again')}`;
  return `<div class="gh"><h3>The last votes</h3><span class="mono dim">${votes.rows.length}</span></div><div class="panel beads">${votes.rows.map((v) => (
    `<div class="bead" data-vote="${esc(v.branch)}"><span class="mono cut">${esc(v.beadId ? shortBeadId(v.beadId) : '–')}</span><span style="min-width:0;overflow-wrap:anywhere">${esc(v.title ?? v.branch)}<small>${voteText(v)}</small></span><span class="dim small">${voteVerdict(v)}</span></div>`)).join('')}</div>${read('Read them again')}`;
}

// ---- the page -----------------------------------------------------------------
/** One read at a time. `again` drops an answer that was on its way: it is older than what was done here. */
function reader(read, isGone) {
  let run = null;
  let old = false;
  async function turn() {
    do { old = false; await read(() => !old && !isGone()); } while (old && !isGone());
  }
  const go = () => {
    if (!isGone()) run ??= turn().finally(() => { run = null; });
    return run;
  };
  return { go, again() { old = !!run; return go(); } };
}

export default function projects({ id, query }, host) {
  const before = pick.id;
  pick = { id, graph: !!id && (query.get('show') === 'graph' || /^#graph\b/.test(location.hash)) };
  ask = null;
  // Another project in the same page: the list, its scroll and the focus stay.
  const stays = !!host.firstElementChild?.matches('[data-page="projects"]');
  if (!stays) host.innerHTML = FRAME;
  const root = host.firstElementChild;
  const [list, rows, pane] = ['.list', '.ls', '.pane'].map((s) => $(s, root));
  const small = window.matchMedia?.(NARROW);
  delete pane.dataset.graph; // a ticket opens the graph once: each visit asks for a new one

  let gone = false;
  let failed = null; // {why}: the last read of the list failed
  let open = false; // the menu
  let rules = { typed: false, was: null, matches: null, wrong: null }; // the form of the second look

  // ---- drawing ----
  /** The slots of the pane, written once for each kind. */
  function frame(kind) {
    if (pane.dataset.kind === kind) return;
    pane.dataset.kind = kind;
    put(pane, kind === 'graph' ? GRAPH : PROJECT);
  }

  function drawProject(p, narrow) {
    const now = Date.now();
    const info = infoOf(p.id);
    const slot = (key, html) => put($(`#p-${key}`, pane), html);
    const groups = beadGroups({ project: p, beads: info.beads ?? [], taken: info.taken ?? [], now, handed: info.handed, running: info.running, editable: info.editable });
    const given = info.beads && (groups.find((g) => g.key === 'given')?.rows.length ?? 0);
    slot('head', headHtml(p, narrow, open, given));
    if (slot('menu', open ? menuHtml(p) : '') && open) {
      const at = $('[data-act="menu"]', pane).getBoundingClientRect();
      Object.assign($('.menu', pane).style, { top: `${at.bottom + 6}px`, right: `${Math.max(8, window.innerWidth - at.right)}px` });
    }
    slot('ask', askHtml(p));
    slot('say', sayHtml(p, info, now));
    slot('card', cardHtml(p, info, given, now));
    slot('beads', beadsHtml(p, info, groups));
    slot('triage-now', !info.triage ? '' : info.triage.mode === 'off' ? 'off' : 'Claude votes, you decide');
    slot('triage-in', info.read ? triageHtml(p, info.triage) : '');
    // A poll never takes away what is being typed.
    if (!rules.typed) {
      rules.was = info.triage;
      slot('rules', info.triage ? rulesHtml(p, info.triage) : '');
    }
    slot('matches', matchesHtml(rules.matches));
    const saves = busy.has(keyOf(p.id, 'rules', p.id));
    for (const n of $$('[data-rule]', pane)) n.disabled = saves;
    slot('rules-foot', !rules.typed ? '' : `${rules.wrong ? `<p class="err" role="alert">${esc(rules.wrong)}</p>` : ''}<div class="acts" style="margin-top:14px">${
      writer(p.id, 'rules', 'Save the rules', { cls: 'pri sm', touch: true })}${saves ? '' : btn('rules-undo', 'Undo', { cls: 'quiet sm' })}</div>`);
    slot('votes', info.triage ? votesHtml(info.votes) : '');
    slot('config-now', 'from .scheduler.json');
    slot('config-in', factsHtml(factsOf(p, now), 'border:0;margin:0;padding:0'));
  }

  function drawPane(narrow) {
    const p = projectOf(pick.id);
    if (p) {
      frame(pick.graph ? 'graph' : 'project');
      if (!pick.graph) { drawProject(p, narrow); return; }
      put($('#p-head', pane), headHtml(p, narrow, false));
      if (!pane.dataset.graph) { pane.dataset.graph = 'on'; openGraph(p); }
      return;
    }
    delete pane.dataset.kind;
    const toList = narrow ? '<a class="btn" data-act="back" href="#projects">All projects</a>' : '';
    const bd = bdProblem(seen.bd);
    if (!pick.id) put(pane, !seen.list?.length ? (seen.list ? noProject : '') : `${bd ? `<div class="in-pane">${problemHtml(bd)}</div>` : ''}${none('Pick a project', '<span> You see which beads LaunchBox does by itself, and which wait for you.</span>')}`);
    else if (seen.list) put(pane, none('This project is not here', '<span> It was removed, or the address is wrong.</span>', toList));
    else put(pane, failed ? none('This project could not be read', ` ${esc(failed.why)}`, again + toList) : `<div class="in-pane"><p class="dim">Reading the project…</p><div aria-hidden="true">${bars}</div></div>`);
  }

  function draw() {
    if (gone) return;
    const narrow = !!small?.matches;
    const had = root.contains(document.activeElement) ? document.activeElement : null;
    const inPane = !!had && pane.contains(had);
    const bd = narrow && !pick.id ? bdProblem(seen.bd) : null;
    rows.toggleAttribute('aria-busy', !seen.list && !failed);
    put(rows, seen.list ? (seen.list.length ? (bd ? problemHtml(bd) : '') + listHtml(Date.now()) : narrow ? noProject : '')
      : failed ? none('The projects could not be read', ` ${esc(failed.why)}`, again)
        : `<div style="padding:14px 10px"><p class="dim">Reading the projects…</p><div aria-hidden="true">${bars}</div></div>`);
    drawPane(narrow);
    list.hidden = narrow && !!pick.id;
    pane.hidden = narrow && !pick.id;
    root.style.gridTemplateColumns = narrow ? 'minmax(0,1fr)' : '';
    // What had the focus is gone. A button that only waits gets it back from refocus().
    if (had && !busy.size && !root.contains(document.activeElement)) (inPane ? $('.ph h2', pane) : $('.item[aria-current]', rows))?.focus({ preventScroll: true });
  }

  /** The focus went with what was drawn away: to the first of these that is there, or the name. */
  function refocus(...wanted) {
    if (gone || (document.activeElement && document.activeElement !== document.body)) return;
    const nodes = [...pane.querySelectorAll('[data-act]')].filter((n) => !n.disabled);
    const node = wanted.map(([act, v]) => nodes.find((n) => n.dataset.act === act && (v === undefined || n.dataset.v === v))).find(Boolean);
    (node ?? $('.ph h2', pane))?.focus({ preventScroll: true });
  }

  // ---- the graph ----
  // The frame is a page of its own and sends no key, so a ticket for one visit is asked for
  // first (public/v2/pages/graph.js says why). The frame may run its script and nothing
  // else: with this page's origin as well it could read the key.
  async function openGraph(p) {
    const box = $('#p-graph', pane);
    put(box, '<p class="dim">Reading the graph…</p>');
    let html;
    try {
      const { ticket } = await api('POST', `${v2(p.id)}/graph-ticket`);
      if (!ticket) throw new Error('LaunchBox gave no ticket for it.');
      html = `<iframe id="p-frame" src="${esc(`${v2(p.id)}/graph.html?ticket=${enc(ticket)}`)}" sandbox="allow-scripts" referrerpolicy="no-referrer" title="How the beads of ${esc(p.name)} depend on each other" style="display:block;width:100%;height:70vh;border:1px solid var(--line);border-radius:var(--r-card);background:var(--surface-2)"></iframe>
<p class="dim small" style="margin-top:10px">bd draws this page, so it keeps its own colours. If it shows an error, bd could not read the beads. ${btn('graph-again', 'Read it again', { cls: 'quiet sm' })}</p>`;
    } catch (err) {
      html = none('The graph could not be read', ` ${esc(failureToast(err) ?? '')}`, btn('graph-again', 'Try again'));
    }
    if (!gone && box.isConnected) put(box, html);
  }

  // ---- reading ----
  const projectsRead = reader(async (fresh) => {
    try {
      const r = await api('GET', '/api/projects');
      if (!fresh()) return;
      failed = null;
      Object.assign(seen, { list: r.projects, bd: r.bd ?? null });
    } catch (err) {
      if (!fresh()) return;
      const why = failureToast(err) ?? ''; // null while the banner says it already
      if (why && why !== failed?.why && seen.list) say(why, 'err');
      failed = { why };
    }
    draw();
  }, () => gone);

  /** {beads} or {failed}. Without the route of ready-all only the given beads are known. */
  async function readReady(info) {
    try {
      const { beads, taken } = await api('GET', `${v2(id)}/ready-all`);
      return { beads, taken, editable: true };
    } catch (err) {
      const noRoute = err.status === 501 || (err.status === 404 && !err.code);
      if (!noRoute) return { failed: { code: err.code ?? null, message: err.message } };
    }
    try {
      const r = await api('GET', `${v1(id)}/ready`);
      if (r.busy) return { failed: { code: 'busy', message: '' }, editable: false };
      if (r.reasons?.length) return { failed: { code: null, message: r.reasons.join('\n') }, editable: false };
      return { beads: r.beads.map((b) => ({ id: b.id, title: b.title, given: true, fit: 'good', why: null })), editable: false };
    } catch (err) { return { failed: { code: err.code ?? null, message: err.message }, editable: info.editable }; }
  }

  const beadsRead = reader(async (fresh) => {
    const info = infoOf(id);
    const [ready, inbox, jobs, triage] = await Promise.all([
      readReady(info), ...['/api/v2/inbox', '/api/jobs', `${v2(id)}/triage`].map((path) => api('GET', path).catch(() => null)),
    ]);
    if (!fresh()) return;
    if (ready.failed?.code === 'unreachable' || ready.failed?.code === 'token_invalid') return; // the banner says it, the last answer stays
    Object.assign(info, { read: true, failed: null, triage }, ready, ready.beads && { at: Date.now() });
    if (inbox) info.handed = handedOf(inbox, id);
    if (jobs) info.running = runningOf(jobs.jobs, id);
    draw();
  }, () => gone);

  const readsBeads = !!id && !pick.graph;
  const load = () => { projectsRead.go(); if (readsBeads) beadsRead.go(); };

  // ---- what a control does ----
  /**
   * Send one thing for this project. `send` answers; `done` takes the answer, changes what
   * is shown and returns what to say. `next` are the controls that may take the focus.
   */
  async function write(act, v, verb, send, done, next = []) {
    const key = keyOf(id, act, v);
    if (busy.has(key)) return null;
    busy.set(key, true);
    draw();
    let err = null;
    try { say(done(await send())); } catch (e) { err = e; }
    busy.delete(key);
    if (err && !gone && act === 'remove-sure' && err.status === 409 && err.data?.held) ask = { id, held: err.data.held };
    else if (err) { const why = whyNot(err, verb); if (why) say(why, 'err', 6000); }
    if (gone) return err;
    projectsRead.again();
    if (readsBeads && projectOf(id)) beadsRead.again();
    draw();
    refocus([act, v], ...next);
    return err;
  }

  const setState = (p, state) => write(state === 'active' ? 'activate' : 'pause', id, 'changed',
    () => api('PUT', v1(id), { state }),
    (r) => { change(id, r.project); return state === 'active' ? activeText(r) : `${p.name} is paused.`; }, [['menu']]);

  async function give(beadId, on) {
    await write(on ? 'give' : 'take-back', beadId, on ? 'given' : 'taken back',
      () => api('PUT', `${v2(id)}/beads/${enc(beadId)}/given`, { on }),
      () => {
        const info = infoOf(id);
        info.beads = info.beads?.map((b) => (b.id === beadId ? { ...b, given: on } : b)) ?? null;
        return on ? `${beadId} is given to LaunchBox. It starts by itself when its turn comes.` : `LaunchBox leaves ${beadId} alone.`;
      }, [[on ? 'take-back' : 'give', beadId]]);
  }

  async function remove(p) {
    const body = ask?.held ? { force: true } : {};
    const err = await write('remove-sure', id, 'removed', () => api('DELETE', v1(id), body), () => {
      seen.list = seen.list?.filter((x) => x.id !== id) ?? null;
      infos.delete(id);
      return `${p.name} is removed.`;
    });
    if (!gone && !err) location.hash = '#projects';
  }

  async function saveRules() {
    const typed = Object.fromEntries($$('[data-rule]', pane).map((n) => [n.dataset.rule, n.value]));
    const [field, wrong] = rulesWrong(typed) ?? [];
    rules.wrong = wrong ?? null;
    if (wrong) { draw(); $(`[data-rule="${field}"]`, pane)?.focus(); return; }
    const body = rulesChanged(rules.was, typed);
    if (!Object.keys(body).length) { undoRules(); say('Nothing changed.'); return; }
    await write('rules', id, 'changed', () => api('PUT', `${v2(id)}/triage/settings`, body), ({ alwaysReviewMatches, ...triage }) => {
      infoOf(id).triage = triage;
      rules = { typed: false, was: triage, matches: alwaysReviewMatches ?? null, wrong: null };
      return 'The rules are saved.';
    }, [['triage']]);
  }

  function undoRules() {
    Object.assign(rules, { typed: false, wrong: null });
    put($('#p-rules', pane), ''); // the same markup is not drawn twice, and what was typed is not in it
    draw();
    refocus(['triage']);
  }

  /** Asked for, not polled: LaunchBox asks git about each of them. */
  async function readVotes() {
    const info = infoOf(id);
    const key = keyOf(id, 'votes');
    if (busy.has(key)) return;
    busy.set(key, true); // so the focus waits for the button too
    info.votes = { wait: true };
    draw();
    try { info.votes = { rows: (await api('GET', `${v2(id)}/triage/history?limit=20`)).rows }; } catch (err) { info.votes = { why: failureToast(err) ?? '' }; }
    busy.delete(key);
    draw();
    refocus(['votes']);
  }

  const DO = {
    burst: (p) => openBurst({ projectId: p.id }),
    rules: saveRules,
    'rules-undo': undoRules,
    votes: readVotes,
    activate: (p) => setState(p, 'active'),
    pause: (p) => setState(p, 'paused'),
    hold: (p) => write('hold', id, 'changed', () => api('POST', `${v2(id)}/hold`, {}), (r) => { change(id, { heldAt: r.heldAt }); return `${p.name} is on hold.`; }, [['menu']]),
    // The server decides if it needs Touch ID; atMac says that somebody is here to give it.
    lift: (p) => write('lift', id, 'changed', () => api('DELETE', `${v2(id)}/hold`, { atMac: true }), () => { change(id, { heldAt: null }); return `The hold on ${p.name} is lifted.`; }, [['menu']]),
    phone: (p) => write('phone', id, 'changed', () => api('PUT', `${v2(id)}/phone-unhold`, { allowed: !p.phoneMayUnhold }), (r) => {
      change(id, { phoneMayUnhold: r.phoneMayUnhold });
      return r.phoneMayUnhold ? 'The phone may lift a hold now.' : 'Only this Mac lifts a hold now.';
    }, [['menu']]),
    look: () => write('look', id, 'looked at', () => api('POST', `${v1(id)}/poll`), (r) => { if (r.project) change(id, r.project); return lookedText(r); }, [['menu']]),
    graph: () => { location.hash = graphOf(id); },
    remove: () => { ask = { id, held: null }; draw(); $('[data-act="keep"]', pane)?.focus(); },
    'remove-sure': remove,
    keep: () => { ask = null; draw(); $('[data-act="menu"]', pane)?.focus(); },
    give: (_, v) => give(v, true),
    'take-back': (_, v) => give(v, false),
    more: (_, v) => { all.add(v); draw(); },
    triage: (p, mode) => (infoOf(id).triage?.mode === mode ? null
      : write('triage', mode, 'changed', () => api('PUT', `${v2(id)}/triage`, { mode }), (t) => { infoOf(id).triage = t; return t.mode === 'off' ? 'The second look is off.' : 'Claude votes on finished branches now.'; })),
    'graph-again': (p) => openGraph(p),
  };

  function closeMenu(focus) {
    if (!open) return;
    open = false;
    draw();
    if (focus) $('[data-act="menu"]', pane)?.focus({ preventScroll: true });
  }

  function onClick(ev) {
    const node = ev.target.closest?.('[data-act]');
    const { act, v } = (root.contains(node) && !node.disabled && node.dataset) || {};
    if (act === 'menu') {
      open = !open;
      draw();
      if (open) $('.menu button:not(:disabled)', pane)?.focus();
      return;
    }
    if (open && (act || !ev.target.closest?.('.menu'))) closeMenu(!!node?.closest('.menu'));
    if (act === 'project') location.hash = addressOf(v);
    else if (act === 'add') openAdd();
    else if (act === 'reload') load();
    else if (DO[act] && projectOf(id)) DO[act](projectOf(id), v);
  }

  function onInput(ev) {
    const key = ev.target.dataset?.rule;
    if (!key || !pane.contains(ev.target)) return;
    Object.assign(rules, { typed: true, wrong: null });
    if (key === 'alwaysReview') rules.matches = null; // they were counted for the patterns before
    draw();
  }

  function onKey(ev) {
    if (ev.key !== 'Escape') return;
    if (open) closeMenu(true);
    else if (ask) DO.keep();
  }

  // On the document: a click anywhere else closes the menu.
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  document.addEventListener('input', onInput);
  small?.addEventListener('change', draw);

  draw();
  if (before !== id) pane.scrollTop = 0;
  if (stays && small?.matches && before !== id) {
    // One of the two is hidden now, and the focus was in it.
    const row = [...rows.querySelectorAll('.item')].find((n) => n.dataset.v === before) ?? $('.item', rows);
    (id ? $('[data-act="back"]', pane) : row)?.focus({ preventScroll: true });
  }
  load();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    clearInterval(timer);
    small?.removeEventListener('change', draw);
    document.removeEventListener('click', onClick);
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('input', onInput);
    // Runs keeps a list and a pane that it finds, and these are not its own.
    if (!/^#(projects?|graph)(?![^/?&])/.test(location.hash)) host.innerHTML = '';
  };
}
