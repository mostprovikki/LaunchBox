// Settings: budget, running, folders and programs, job types, remove
// (docs/design/v3/README.md, section 2). The fields wait for Save, and only what was
// changed is sent. Keep awake, the look and Read now work at once.
//
// The form is drawn once and again after a save. What a poll brings has slots of its
// own (#s-five, #s-week, #s-day, #s-awake), so it never touches a field.
import { api, failureToast } from '../../v2/api.js';
import {
  USAGE_SHOW_OPTIONS, armPhraseMatches, countDirty, historySeries, msToSec, parseExtField, secToMs, usageShowSelected, usageShowWire,
} from '../../v2/pages/settings-logic.js';
import { draw as drawFrame } from '../chrome.js';
import { $, $$, btn, esc, hm, ic, mid, plural, put, say } from '../ui.js';

const POLL_MS = 60_000;
const HOUR = 3_600_000;
const BAR = 0.54; // the height of 1% in the drawing of 56
const TOUCH = 'Changing it asks for Touch ID';

// ---- the fields ---------------------------------------------------------------
// `show` turns the stored value into what the control holds, `wire` turns it back.
const keep = { kind: 'range', show: (v) => 100 - v, wire: (v) => 100 - Number(v) };
const num = (unit) => ({ kind: 'num', unit, wire: Number });

const CORE = {
  budgetGuard: { kind: 'sw', label: 'Stop at my reserve', text: 'LaunchBox starts nothing once only the reserve is left' },
  reserveFiveHourPct: { ...keep, label: 'Keep of the 5-hour window', text: 'For your own work' },
  reserveWeeklyPct: { ...keep, label: 'Keep of the week', text: 'For your own work' },
  pauseOnWarning: { kind: 'sw', label: 'Also stop when Claude warns', text: 'Claude sends a warning before a limit' },
  usagePollSec: { ...num('seconds'), label: 'Ask Claude every', text: 'How often your use is read. It costs nothing' },
  usageWarnPct: { ...num('% used'), label: 'Show as low at', text: 'The budget changes its colour here. It stops nothing' },
  usageCritPct: { ...num('% used'), label: 'Show as very low at', text: 'A second colour, only in version 2 of these pages. It stops nothing' },
  usageShow: {
    kind: 'pick', options: USAGE_SHOW_OPTIONS, label: 'Budget in version 2', text: 'How its Overview page shows the two windows', show: usageShowSelected, wire: usageShowWire,
  },
  softGraceMs: { kind: 'num', unit: 'seconds', label: 'Time to finish a step', text: 'When you pause, a run gets this long', show: msToSec, wire: (v) => secToMs(Number(v)) },
  awakeResetLeadMin: { ...num('minutes'), label: 'Stay awake before a reset', text: 'For jobs that start after a reset, when the Mac is kept awake while jobs are scheduled' },
  burstMinGapMin: { ...num('minutes'), label: 'Space between burst runs', text: 'A burst waits this long before it starts the next run' },
  projectRoots: { kind: 'lines', touch: true, label: 'Project folders', text: 'LaunchBox looks for projects here. One folder on each line' },
  worktreeRoot: { kind: 'path', touch: true, label: 'Work folders', text: 'One for each running bead' },
  bdPath: { kind: 'path', touch: true, label: 'bd', text: 'The program that reads your beads' },
  beadsPollSec: { ...num('seconds'), label: 'Look for new beads every', text: 'In each project that is switched on' },
};
// What the pages say about a setting that a job type brings. Another one has the server's words.
const KNOWN = {
  claudePath: { label: 'claude', text: 'The program that runs your work', touch: true },
  maxConcurrent: { label: 'Claude runs at the same time', text: 'The next one waits for a free place' },
};

/** Every field with its stored value, by id: a core key, or "<job type>.<key>". */
function fieldsOf(settings, types) {
  const out = new Map();
  const add = (id, f, stored) => out.set(id, { id, key: id, ...f, stored, was: f.show ? f.show(stored) : f.kind === 'sw' ? !!stored : stored ?? '' });
  for (const [key, f] of Object.entries(CORE)) add(key, f, settings[key]);
  for (const type of types) {
    for (const spec of type.settings) {
      const words = KNOWN[spec.key] ?? { label: spec.label ?? spec.key, text: spec.hint ?? '' };
      add(`${type.id}.${spec.key}`, {
        ...words, key: spec.key, type: type.id, spec, kind: spec.type === 'number' ? 'num' : 'path', wire: (v) => parseExtField(spec, v).value,
      }, settings.extensions?.[type.id]?.[spec.key] ?? spec.default);
    }
  }
  return out;
}

/** The server's sentence without the name of the field, which stands beside it. */
function plain(f, message) {
  const name = [f.key, f.spec?.label].find((n) => n && message.startsWith(`${n} `));
  let rest = name ? message.slice(name.length).trim() : message;
  if (f.key === 'softGraceMs') rest = rest.replace(/\d+/g, (n) => msToSec(Number(n)));
  rest = rest.replace(/\b[a-z]+[A-Z]\w*\b/g, (word) => (CORE[word] ? `“${CORE[word].label}”` : word));
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}
const isAbout = (f, message) => [f.key, f.spec?.label].some((n) => n && message.startsWith(`${n} `));

/** Why a write was not done; null while the banner says it. `done` is the verb: "saved". */
function whyNot(err, done) {
  if (err.code === 'unreachable') return `LaunchBox did not answer, so it is not known if this was ${done}. Look again before you repeat it.`;
  if (err.code === 'approval_denied') return `Touch ID was cancelled. Nothing was ${done}.`;
  if (err.code === 'approval_timeout') return `Touch ID got no answer. Nothing was ${done}.`;
  return failureToast(err);
}

/** The highest use in each of the last 24 hours, oldest first. null is an hour without a reading. */
export function dayBars(snapshots, now = Date.now()) {
  const bars = Array(24).fill(null);
  for (const { t, pct } of historySeries(snapshots, 'five_hour')) {
    const i = 23 - Math.floor(Math.max(0, now - t) / HOUR);
    if (i >= 0) bars[i] = Math.max(bars[i] ?? 0, pct);
  }
  return bars;
}

// ---- markup -------------------------------------------------------------------
const cell = (title, small, more = '') => `<div>${title}${small ? `<small>${small}</small>` : ''}${more}</div>`;
const group = (title, rows) => `<div class="sgroup"><h3>${title}</h3><div class="panel">${rows}</div></div>`;
const slot = (id) => `<div class="srow" id="${id}"></div>`;

function control(f) {
  const id = esc(f.id);
  const v = esc(f.was);
  const all = `id="f-${id}" data-key="${id}" aria-label="${esc(f.label)}" aria-describedby="e-${id}"`;
  if (f.kind === 'sw') return `<input type="checkbox" class="sw" role="switch" ${all}${f.was ? ' checked' : ''}>`;
  if (f.kind === 'pick') {
    return `<select class="sel" ${all}>${f.options.map((o) => `<option value="${esc(o.value)}"${o.value === f.was ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
  }
  if (f.kind === 'range') {
    // A reserve above half was set in version 2: the slider must reach it.
    const max = Math.max(50, Number(f.was));
    return `<input type="range" min="0" max="${max}" value="${v}" style="--v:${(f.was / max) * 100}%" ${all}><b class="mono" style="width:38px;text-align:right">${v}%</b>`;
  }
  if (f.kind === 'lines') {
    // The line break after the tag is dropped by the parser, so a first empty line stays.
    return `<textarea class="in mono" rows="${Math.max(2, String(f.was).split('\n').length)}" style="height:auto;padding:7px 11px;resize:vertical" spellcheck="false" ${all}>\n${v}</textarea>`;
  }
  if (f.kind === 'num') {
    return `<span class="acts"><input class="in n mono" type="number" step="any" value="${v}" ${all}>${f.unit ? `<span class="dim small">${f.unit}</span>` : ''}</span>`;
  }
  return `<input class="in mono" value="${v}" spellcheck="false" autocomplete="off" ${all}>`;
}

function fieldRow(f, asks) {
  const small = [f.text, f.touch && asks && TOUCH].filter(Boolean).map(esc).join('. ');
  return `<div class="srow">${cell(esc(f.label), small, `<p class="err" id="e-${esc(f.id)}" hidden></p>`)}${control(f)}</div>`;
}

function formHtml(settings, types, fields) {
  const asks = !settings.approvalDegraded;
  const rows = (...ids) => ids.map((id) => fieldRow(fields.get(id), asks)).join('');
  const own = [...fields.values()].filter((f) => f.type);
  const programs = own.filter((f) => f.touch);
  const more = types.map((type) => [type, own.filter((f) => f.type === type.id && !f.touch)]).filter(([, list]) => list.length);
  return group('Budget', `${slot('s-five')}${slot('s-week')}<div class="srow" id="s-day" style="display:block"></div>${
    rows('budgetGuard', 'reserveFiveHourPct', 'reserveWeeklyPct', 'pauseOnWarning', 'usagePollSec', 'usageWarnPct', 'usageCritPct', 'usageShow')}`)
    + group('Running', `${slot('s-awake')}${rows('awakeResetLeadMin', 'softGraceMs', 'burstMinGapMin')}${slot('s-look')}`)
    + group('Where things are', rows('projectRoots', 'worktreeRoot', 'bdPath', ...programs.map((f) => f.id), 'beadsPollSec'))
    + more.map(([type, list]) => group(esc(type.name), rows(...list.map((f) => f.id)))).join('')
    + group('Remove', `<div class="srow">${cell('Clear all data', 'Jobs, runs, logs and the list of your projects. The project folders stay as they are')}${
      btn('danger', 'Clear all data…', { cls: 'bad quiet', data: { v: 'cleanup' } })}</div><div class="srow">${
      cell('Uninstall LaunchBox', 'It stops and does not start again, and its data is deleted')}${
      btn('danger', 'Uninstall…', { cls: 'bad quiet', data: { v: 'uninstall' } })}</div>`);
}

function windowHtml(label, w, usage) {
  const known = usage?.available !== false && typeof w?.percent === 'number';
  const small = !usage ? 'Reading…' : !known ? 'Claude gave no reading. The limits below do nothing until it does'
    : [w.resetsAt && `Resets ${mid(w.resetsAt)}`, usage.stale && usage.capturedAt && `Claude gave no new reading since ${mid(usage.capturedAt)}`].filter(Boolean).join('. ');
  return `${cell(label, small)}<b class="mono">${known ? `${Math.round(w.percent)}% used` : 'not known'}</b>`;
}

/** `line`: the use at which the reserve begins, or null while it stops nothing. */
function dayHtml({ usage, snapshots, historyFailed, reading }, line) {
  const at = usage?.capturedAt ? `Read ${mid(usage.capturedAt).replace(/^today /, 'at ')}` : '';
  const read = reading ? '<button type="button" class="btn sm wait" disabled>Reading…</button>' : btn('read', 'Read now', { cls: 'sm', writes: true });
  const head = `<div class="acts" style="margin-bottom:10px">The last 24 hours<span class="push dim small">${at}</span>${read}</div>`;
  const bars = dayBars(snapshots);
  if (bars.every((b) => b === null)) return `${head}<small>${historyFailed ? 'They could not be read' : snapshots ? 'No reading yet' : 'Reading…'}</small>`;
  const step = 220 / 24;
  const rects = bars.map((pct, i) => {
    if (pct === null) return '';
    const h = Math.max(1, Math.min(100, pct) * BAR);
    return `<rect x="${(i * step).toFixed(2)}" y="${(56 - h).toFixed(2)}" width="${(step - 2).toFixed(2)}" height="${h.toFixed(2)}" rx="1.500" fill="var(--dial-1)"/>`;
  }).join('');
  const y = line === null ? 0 : 56 - line * BAR;
  return `${head}<svg class="spark" viewBox="0 0 220 56" preserveAspectRatio="none" role="img" aria-label="5-hour window use over the last 24 hours, highest ${
    Math.round(Math.max(...bars))}%">${rects}${line === null ? '' : `<line x1="0" x2="220" y1="${y}" y2="${y}" stroke="var(--ink-2)" stroke-dasharray="3 3" vector-effect="non-scaling-stroke"/>`}</svg>${
    line === null ? '' : '<small>The line is where your reserve begins.</small>'}`;
}

const AWAKE = [['off', 'Never'], ['auto', 'While jobs are scheduled'], ['30', 'For 30 minutes'], ['60', 'For 1 hour'], ['240', 'For 4 hours'], ['480', 'For 8 hours'], ['on', 'Always']];

function awakeHtml(awake, busy) {
  // How long was picked is not stored, only until when.
  const list = awake?.mode === 'timed' ? [['timed', `Until ${mid(awake.until).replace(/^today /, '')}`], ...AWAKE] : awake ? AWAKE : [['', 'Not known']];
  const now = !awake || awake.mode === 'off' ? '' : awake.active ? '. It is kept awake now' : '. It may sleep now';
  return `${cell('Keep this Mac awake', `A job cannot start while it sleeps${now}`)}<select class="sel" id="s-awake-pick" aria-label="Keep this Mac awake"${awake && !busy ? ' data-mutating' : ' disabled'}>${
    list.map(([v, label]) => `<option value="${v}"${v === awake?.mode ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
}

function lookHtml() {
  const now = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  return `${cell('Look', 'Only in this browser')}<div class="seg" role="group" aria-label="Look">${[['light', 'Light'], ['dark', 'Dark']].map(([v, label]) => (
    `<button type="button" data-act="look" data-v="${v}" aria-pressed="${v === now}">${label}</button>`)).join('')}</div>`;
}

const noteHtml = (s) => (!s?.approvalDegraded ? '' : `<div class="why w" style="margin:22px 0 0">${ic('fail')}<span>Touch ID does not work here, so LaunchBox does everything without asking you first. ${
  esc(s.approvalDegradedReason ?? '')}</span></div>`);

const ASK = `<div class="panel savebar" role="alertdialog" aria-label="Leave without saving?" style="flex-wrap:wrap"><b>Leave without saving?</b><span class="dim">What you changed is lost.</span>${
  btn('stay', 'Stay', { cls: 'push' })}${btn('leave', 'Leave', { cls: 'bad' })}</div>`;

const REMOVE = {
  cleanup: {
    title: 'Clear all data?', button: 'Clear all data', path: '/api/cleanup', done: 'All data is cleared.',
    text: 'All jobs, runs and logs are deleted, running work stops, and LaunchBox forgets your projects. This cannot be undone. The project folders and their beads stay.',
  },
  uninstall: {
    title: 'Uninstall LaunchBox?', button: 'Uninstall', path: '/api/uninstall', done: 'LaunchBox stops now and is removed.',
    text: 'LaunchBox stops, and running work stops with it. Its data folder is deleted, with all jobs, runs and logs, and the work folders that are in it. This cannot be undone. Your projects and their beads stay.',
  },
};

const dialogHtml = (word) => `<div class="scrim"><div class="dlg" role="dialog" aria-modal="true" aria-labelledby="s-sure-t"><div class="b"><h2 id="s-sure-t">${REMOVE[word].title}</h2><p style="margin-top:6px">${
  REMOVE[word].text}</p><label class="f" style="margin-top:16px"><span>Type ${word} to go on</span><input class="in mono" id="s-sure" autocomplete="off" autocapitalize="off" spellcheck="false"></label><div id="s-sure-no"></div></div><div class="ft"></div></div></div>`;

// ---- the page -----------------------------------------------------------------
export default function settings(_, host) {
  const here = location.hash;
  host.innerHTML = '<div class="set"><h1>Settings</h1><div id="s-note"></div><form id="s-form" novalidate><fieldset style="margin:0;border:0;padding:0;min-width:0"></fieldset><div id="s-bar" style="display:contents"></div></form></div><div id="s-dialog"></div>';
  const root = host;
  const [form, set, barHost, dialog] = ['#s-form', '#s-form fieldset', '#s-bar', '#s-dialog'].map((s) => $(s, root));

  let gone = false;
  let stored = null; // GET /api/settings
  let types = []; // the job types that have settings
  let fields = new Map();
  let failed = null; // {why}: the settings could not be read
  let saving = false;
  let refused = null; // a sentence that belongs to no field
  let leaveTo = null; // where the reader wanted to go when the page asked
  let ask = null; // {word, busy, why}: the open question about removing
  let writes = 0; // a poll that began before a write brings an older answer
  const live = { usage: null, awake: null, noAwake: false, awakeBusy: false, snapshots: null, historyOf: null, historyFailed: false, reading: false };

  // ---- the values ----
  const nodeOf = (id) => $$('[data-key]', set).find((n) => n.dataset.key === id);
  const valueOf = (id) => { const n = nodeOf(id); return n.type === 'checkbox' ? n.checked : n.value; };
  const changed = () => [...fields.values()].filter((f) => countDirty({ v: f.was }, { v: valueOf(f.id) }, ['v']) > 0);
  const errNode = (id) => document.getElementById(`e-${id}`);
  const wrong = () => [...fields.values()].filter((f) => !errNode(f.id).hidden);

  function mark(f, message) {
    const p = errNode(f.id);
    p.textContent = message ?? '';
    p.hidden = !message;
    if (message) nodeOf(f.id).setAttribute('aria-invalid', 'true');
    else nodeOf(f.id).removeAttribute('aria-invalid');
  }

  // ---- drawing ----
  function drawForm() {
    if (!stored) {
      put(set, failed ? `<div class="none"><b>The settings could not be read</b><span> ${esc(failed.why)}</span>${btn('reload', 'Try again')}</div>`
        : '<div style="margin-top:30px"><p class="dim">Reading the settings…</p><div aria-hidden="true"><div class="sk" style="margin-top:14px;width:70%"></div><div class="sk" style="margin-top:14px;width:45%"></div></div></div>');
      return;
    }
    fields = fieldsOf(stored, types);
    put($('#s-note', root), noteHtml(stored));
    // Not put(): the same markup must be drawn again to take back what was typed.
    set.innerHTML = formHtml(stored, types, fields);
    drawLive();
    drawBar();
  }

  function drawDay() {
    put($('#s-day', set), dayHtml(live, valueOf('budgetGuard') ? 100 - Number(valueOf('reserveFiveHourPct')) : null));
  }

  function drawLive() {
    if (gone || !stored) return;
    put($('#s-five', set), windowHtml('5-hour window', live.usage?.windows?.five_hour, live.usage));
    put($('#s-week', set), windowHtml('This week', live.usage?.windows?.seven_day, live.usage));
    drawDay();
    const awake = $('#s-awake', set);
    awake.hidden = live.noAwake;
    put(awake, awakeHtml(live.awake, live.awakeBusy));
    put($('#s-look', set), lookHtml());
  }

  function barHtml() {
    if (leaveTo !== null) return ASK;
    const list = changed();
    if (!list.length) return '';
    const bad = wrong().length;
    const touch = stored.approvalDegraded ? false : list.some((f) => f.touch);
    const no = bad ? `Not saved. ${plural(bad, 'field needs', 'fields need')} a change.` : refused;
    const save = saving ? `<button type="submit" class="btn wait pri" disabled>${touch ? 'Waiting for Touch ID…' : 'One moment…'}</button>`
      : '<button type="submit" class="btn pri" data-act="save" data-mutating>Save changes</button>';
    return `<div class="panel savebar"><span style="min-width:0;overflow-wrap:anywhere"${no ? ' class="err" role="alert"' : ''}>${esc(no || (touch ? 'Saving this asks for Touch ID' : 'You changed something'))}</span>${
      saving ? '<span class="push"></span>' : btn('undo', 'Undo', { cls: 'quiet push' })}${save}</div>`;
  }

  function drawBar() {
    if (gone || !stored) return;
    set.disabled = saving;
    put(barHost, barHtml());
  }

  function drawAsk() {
    const { word, busy, why } = ask;
    put($('#s-sure-no', dialog), why ? `<p class="err" role="alert">${esc(why)}</p>` : '');
    const ready = armPhraseMatches($('#s-sure', dialog).value, word);
    const text = REMOVE[word].button;
    // Without data-mutating until the word is there: main.js would switch it on.
    put($('.ft', dialog), busy ? `<button type="button" class="btn wait bad" disabled>${stored.approvalDegraded ? 'One moment…' : 'Waiting for Touch ID…'}</button>`
      : btn('close', 'Cancel', { cls: 'quiet' }) + (ready ? btn('really', text, { cls: 'bad', writes: true })
        : `<button type="button" class="btn bad" data-act="really" disabled>${text}</button>`));
    $('#s-sure', dialog).disabled = busy;
  }

  // ---- reading ----
  async function readHistory() {
    const of = live.usage?.capturedAt ?? 'none';
    if (live.historyOf === of) return;
    const sec = Number(stored?.usagePollSec) || 60;
    try {
      const { snapshots } = await api('GET', `/api/usage/history?okOnly=1&limit=${Math.min(2000, Math.ceil(86_400 / sec) + 100)}`);
      Object.assign(live, { snapshots, historyOf: of, historyFailed: false });
    } catch { live.historyFailed = true; }
    drawLive();
  }

  async function readLive() {
    const mine = writes;
    const [usage, awake] = await Promise.allSettled([api('GET', '/api/usage'), api('GET', '/api/awake')]);
    if (gone) return;
    if (mine === writes) {
      if (usage.status === 'fulfilled') live.usage = usage.value;
      if (awake.status === 'fulfilled') live.awake = awake.value;
    }
    live.noAwake = awake.reason?.status === 501; // this LaunchBox was started without it
    drawLive();
    await readHistory();
  }

  /** The stored values. A form with something typed in it is left as it is. */
  async function readSettings() {
    try {
      const [s, e] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/extensions')]);
      if (gone || (stored && changed().length)) return;
      stored = s;
      types = e.extensions.filter((x) => x.settings?.length);
      failed = null;
    } catch (err) {
      failed = { why: failureToast(err) ?? '' }; // null while the banner says it already
      if (gone || stored) return;
    }
    drawForm();
  }

  async function load() {
    if (!stored) await readSettings();
    if (stored && !gone) await readLive();
  }

  // ---- what a control does ----
  function onTyped(node) {
    const f = fields.get(node.dataset.key);
    if (f.kind === 'range') {
      node.style.setProperty('--v', `${(node.value / node.max) * 100}%`);
      node.nextElementSibling.textContent = `${node.value}%`;
    }
    if (f.key === 'reserveFiveHourPct' || f.key === 'budgetGuard') drawDay();
    refused = null;
    mark(f, null);
    drawBar();
  }

  function undo() {
    const first = changed()[0];
    refused = null;
    drawForm();
    if (first) nodeOf(first.id).focus({ preventScroll: true });
  }

  /** What is wrong before it is sent. The limits of a core setting are the server's to say. */
  function check(f) {
    const v = valueOf(f.id);
    if (f.kind === 'num' && (v.trim() === '' || !Number.isFinite(Number(v)))) return 'Type a number';
    const error = f.spec && parseExtField(f.spec, v).error;
    return error ? plain(f, error) : null;
  }

  async function save() {
    const list = stored ? changed() : [];
    if (saving || !list.length) return;
    refused = null;
    for (const f of list) mark(f, check(f));
    if (wrong().length) { drawBar(); nodeOf(wrong()[0].id).focus(); return; }
    const body = {};
    for (const f of list) {
      const value = f.kind === 'sw' ? valueOf(f.id) : f.wire ? f.wire(valueOf(f.id), f.stored) : valueOf(f.id);
      if (f.type) ((body.extensions ??= {})[f.type] ??= {})[f.key] = value;
      else body[f.key] = value;
    }
    saving = true;
    drawBar();
    let error = null;
    try { await api('PUT', '/api/settings', body); } catch (err) { error = err; }
    saving = false;
    if (error) {
      const messages = error.status === 400 ? error.data?.errors ?? [] : [];
      const rest = [];
      for (const message of messages) {
        const f = list.find((x) => isAbout(x, message));
        if (f && !gone) mark(f, plain(f, message)); else rest.push(message);
      }
      refused = !messages.length ? whyNot(error, 'saved') : rest.length ? `Not saved. ${rest.join('. ')}` : null;
      if (gone) { if (refused) say(refused, 'err'); return; }
      drawBar();
      (wrong().length ? nodeOf(wrong()[0].id) : $('[data-act="save"]', barHost))?.focus();
      return;
    }
    say('Saved.');
    if (gone) return;
    leaveTo = null;
    // What was typed is stored now. The read shows it as the server keeps it: ~ becomes a path.
    for (const f of list) f.was = valueOf(f.id);
    drawBar();
    nodeOf(list[0].id).focus({ preventScroll: true });
    await readSettings();
    if (!gone && document.activeElement === document.body) nodeOf(list[0].id)?.focus({ preventScroll: true });
  }

  async function readNow() {
    live.reading = true;
    drawLive();
    writes++;
    try {
      live.usage = await api('POST', '/api/usage/refresh');
      say(live.usage.ok ? 'Read just now.' : 'Claude gave no reading.', live.usage.ok ? '' : 'err');
    } catch (err) {
      const wait = err.data?.retryAfterSec;
      const why = err.status === 429 ? `It was read a moment ago. Try again${wait ? ` in ${plural(wait, 'second')}` : ' soon'}.` : failureToast(err);
      if (why) say(why, 'err');
    }
    live.reading = false;
    if (gone) return;
    drawLive();
    if (document.activeElement === document.body) $('[data-act="read"]', set)?.focus({ preventScroll: true });
    await readHistory();
  }

  async function setAwake(v) {
    if (v === 'timed') return;
    live.awakeBusy = true;
    drawLive();
    writes++;
    try {
      live.awake = await api('PUT', '/api/awake', /^\d+$/.test(v) ? { mode: 'timed', minutes: Number(v) } : { mode: v });
      say('Saved.');
    } catch (err) {
      const why = err.code === 'unreachable' ? whyNot(err, 'saved') : failureToast(err);
      if (why) say(why, 'err');
    }
    live.awakeBusy = false;
    if (gone) return;
    drawLive();
    if (document.activeElement === document.body) $('#s-awake-pick', set)?.focus({ preventScroll: true });
  }

  function setLook(v) {
    document.documentElement.dataset.theme = v; // the watcher below draws the row
    try { localStorage.setItem('lb-theme', v); } catch { /* the choice lasts until the page closes */ }
    drawFrame();
  }

  function openAsk(word) {
    ask = { word, busy: false, why: null };
    put(dialog, dialogHtml(word));
    drawAsk();
    $('#s-sure', dialog).focus();
  }

  function closeAsk() {
    const { word } = ask;
    ask = null;
    put(dialog, '');
    $(`[data-act="danger"][data-v="${word}"]`, set)?.focus({ preventScroll: true });
  }

  async function remove() {
    const mine = ask;
    if (!mine || mine.busy || !armPhraseMatches($('#s-sure', dialog).value, mine.word)) return;
    Object.assign(mine, { busy: true, why: null });
    drawAsk();
    const { path, done } = REMOVE[mine.word];
    let why = null;
    try {
      await api('POST', path);
    } catch (err) {
      why = whyNot(err, mine.word === 'cleanup' ? 'deleted' : 'removed') ?? 'This page is signed out.';
    }
    if (!why) say(done, '', 8000); else if (gone) say(why, 'err');
    if (gone) return;
    if (why) {
      Object.assign(mine, { busy: false, why });
      drawAsk();
      $('#s-sure', dialog).focus();
      return;
    }
    closeAsk();
    if (mine.word === 'cleanup') { live.historyOf = null; await readLive(); }
  }

  // ---- leaving with something unsaved ----
  // It listens before the router does (a capturing listener goes first), so a link, the
  // side bar and the Back button are all held here, and the form is never taken away.
  const isDirty = () => !!stored && changed().length > 0;

  function onHash(ev) {
    const to = location.hash;
    if (!isDirty() || to === here || /[#&?]token=/.test(to)) return;
    ev.stopImmediatePropagation();
    history.replaceState(null, '', `${location.pathname}${location.search}${here}`);
    if (ask && !ask.busy) closeAsk();
    leaveTo = to;
    drawBar();
    $('[data-act="stay"]', barHost)?.focus();
  }

  function stay() {
    leaveTo = null;
    drawBar();
    nodeOf(changed()[0].id).focus();
  }

  function leave() {
    const to = leaveTo;
    leaveTo = null;
    drawForm(); // the stored values: nothing is unsaved now
    location.hash = to;
  }

  const onUnload = (ev) => { if (isDirty()) ev.preventDefault(); };

  // ---- listening ----
  function onClick(ev) {
    if (ev.target.matches('.scrim')) { if (!ask.busy) closeAsk(); return; }
    const node = ev.target.closest('[data-act]');
    if (!node || node.disabled) return;
    const { act, v } = node.dataset;
    if (act === 'undo') undo();
    else if (act === 'read') readNow();
    else if (act === 'look') setLook(v);
    else if (act === 'danger') openAsk(v);
    else if (act === 'close') closeAsk();
    else if (act === 'really') remove();
    else if (act === 'reload') load();
    else if (act === 'stay') stay();
    else if (act === 'leave') leave();
  }

  function onInput(ev) {
    if (ev.target.id === 's-sure') { ask.why = null; drawAsk(); } else if (ev.target.dataset.key) onTyped(ev.target);
  }

  function onChange(ev) {
    if (ev.target.id === 's-awake-pick') setAwake(ev.target.value);
  }

  function onKey(ev) {
    if (ev.isComposing) return;
    if (!ask) { if (ev.key === 'Escape' && leaveTo !== null) stay(); return; }
    if (ev.key === 'Escape' && !ask.busy) closeAsk();
    else if (ev.key === 'Enter' && ev.target.id === 's-sure') { ev.preventDefault(); remove(); } else if (ev.key === 'Tab') {
      const list = $$('button,input', dialog).filter((n) => !n.disabled);
      if (!list.length) return;
      ev.preventDefault();
      list[(list.indexOf(document.activeElement) + (ev.shiftKey ? -1 : 1) + list.length) % list.length].focus();
    }
  }

  const onSubmit = (ev) => { ev.preventDefault(); save(); };

  const listeners = [[root, 'click', onClick], [root, 'input', onInput], [root, 'change', onChange], [root, 'keydown', onKey], [form, 'submit', onSubmit], [window, 'beforeunload', onUnload]];
  for (const [node, name, fn] of listeners) node.addEventListener(name, fn);
  window.addEventListener('hashchange', onHash, true);
  // The side bar changes the look too.
  const look = new MutationObserver(drawLive);
  look.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  drawForm();
  load();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    clearInterval(timer);
    look.disconnect();
    for (const [node, name, fn] of listeners) node.removeEventListener(name, fn);
    window.removeEventListener('hashchange', onHash, true);
    host.innerHTML = '';
  };
}
