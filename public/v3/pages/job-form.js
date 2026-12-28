// The form of one job (docs/design/v3/README.md, section 2). What is typed lives in a
// draft, the form state of ../../v2/pages/job-form-logic.js, whose rules are the only ones.
//
// The markup is written when the shape of the form changes (another kind of schedule,
// one more row). Everything else, a wrong field, a next start, the folded line, is put
// into the nodes that are there, so typing never moves the cursor.
import { api, failureToast } from '../../v2/api.js';
import {
  LIMITS, NOTIFY_OPTIONS, PRESETS, WEEKDAYS, firesText, jobToForm, newRow, pad2, rowToEntry, validateForm,
} from '../../v2/pages/job-form-logic.js';
import { $, $$, btn, esc, ic, mid, plural, put } from '../ui.js';

const PREVIEW_MS = 250; // a cron line is typed letter by letter

// ---- the draft ------------------------------------------------------------------
let count = 0;
/** What the form of a job starts from; it changes only when the job was changed elsewhere. */
export const sourceOf = (job) => JSON.stringify(jobToForm(job));

export function newDraft({ key, job = null, clone = false, extensions }) {
  const form = jobToForm(job, { clone });
  if (!job && !extensions.has(form.type) && extensions.size) form.type = [...extensions.keys()][0];
  return {
    n: ++count, key, id: clone ? null : job?.id ?? null, form, base: structuredClone(form), source: sourceOf(job),
    errors: [], refused: null, saving: false,
  };
}

export const isDirty = (draft) => JSON.stringify(draft.form) !== JSON.stringify(draft.base);

/** Switched on or off in the list: that is saved already, so it is no change of the form. */
export function setEnabled(draft, job) {
  draft.form.enabled = job.enabled;
  draft.base.enabled = job.enabled;
  draft.source = sourceOf(job);
}

// ---- words ----------------------------------------------------------------------
const KINDS = [
  ...PRESETS.map((p) => [p.id, { daily: 'Every day', weekdays: 'Weekdays', weekly: 'Weekly', hourly: 'Every hour' }[p.id] ?? p.label]),
  ['once', 'Once'], ['afterReset', 'After the window resets'], ['cron', 'Cron'],
];
const TELL = { failure: ['when it fails', 'tells you when it fails'], always: ['every time', 'tells you every time'], never: ['never', 'never tells you'] };
const EMPTY = { cron: 'Minute, hour, day, month, weekday.', once: 'Pick a day and a time.' };
// Of the claude extension's own field: the most expensive surprise of an unattended job.
const HINTS = { permMode: 'With “accept edits” it cannot run commands: a job that runs tests or commits needs auto.' };

const kindOf = (row) => (row.kind === 'preset' ? row.preset : row.kind);

function limitsText(form) {
  return [
    `stops after ${form.timeoutMin === '' ? '?' : form.timeoutMin} min`, plural(Number(form.retryCount), 'retry', 'retries'), TELL[form.notify]?.[1],
    form.minHeadroomPct !== '' && form.minHeadroomPct != null && `needs ${form.minHeadroomPct}% free`,
    form.ignoreGuard && 'ignores the budget', form.enabled === false && 'switched off',
  ].filter(Boolean).join(', ');
}

/** [text, is it wrong] for what the server answered about one schedule. */
function nextText(preview) {
  const f = firesText(preview);
  if (f.tone === 'bad') return [f.text, true];
  if (f.first) return [`Next: ${preview.next.map((x) => mid(x)).join(', then ')}`, false];
  return [f.unknown ? 'The reset time is not known yet, so neither is this one.' : 'This time is in the past, so it will not start.', false];
}

// ---- markup ---------------------------------------------------------------------
const idOf = (name) => esc(`jf-${name}`);
const errHtml = (field) => `<p class="err" id="${idOf(`err-${field}`)}" data-err="${esc(field)}" hidden></p>`;
const options = (list, now) => list.map(([v, name]) => `<option value="${esc(v)}"${String(v) === String(now) ? ' selected' : ''}>${esc(name)}</option>`).join('');

/** `m` is the place in the form state, `field` the name validateForm() gives its errors. */
const attrs = (m, field, more = '') => `id="${idOf(m)}" data-m="${esc(m)}" data-field="${esc(field)}" aria-describedby="${idOf(`err-${field}`)}"${more && ` ${more}`}`;
const input = (m, value, { field = m, type = 'text', cls = '', more = '' } = {}) => (
  `<input class="${`in ${cls}`.trim()}" type="${type}" value="${esc(value)}" ${attrs(m, field, more)}>`);
const number = (m, value, [min, max], o = {}) => input(m, value, { ...o, type: 'number', cls: 'mono', more: `min="${min}" max="${max}" ${o.more ?? ''}` });
const select = (m, value, list, { field = m, more = '' } = {}) => `<select class="sel" ${attrs(m, field, more)}>${options(list, value)}</select>`;
const toggle = (m, on) => `<input type="checkbox" class="sw" role="switch" ${attrs(m, m)}${on ? ' checked' : ''}>`;
const labelled = (name, control, field, hint = '') => (
  `<label class="f"><span>${esc(name)}</span>${control}${hint && `<small>${esc(hint)}</small>`}${errHtml(field)}</label>`);

function extHtml(f, form, only = false) {
  const m = `params.${f.key}`;
  const v = form.params?.[f.key] ?? f.default ?? '';
  const mono = form.type === 'command' || f.key === 'extraArgs' ? 'mono' : '';
  const more = `placeholder="${esc(f.placeholder ?? '')}"${only ? ` aria-label="${esc(f.label ?? f.key)}"` : ''}`;
  let control;
  // The parser eats one new line at the start of a textarea.
  if (f.type === 'textarea') control = `<textarea class="ta ${mono}" rows="${Number(f.rows) || 3}" ${attrs(m, m, more)}>\n${esc(v)}</textarea>`;
  else if (f.type === 'select') control = select(m, v, (f.options ?? []).map((o) => [o.value, o.label]));
  else if (f.type === 'checkbox') control = toggle(m, !!v);
  else if (f.type === 'number') control = input(m, v, { type: 'number', cls: 'mono', more: `${f.min != null ? `min="${esc(f.min)}" ` : ''}${f.max != null ? `max="${esc(f.max)}" ` : ''}${more}` });
  else control = input(m, v, { cls: mono, more });
  return only ? control + errHtml(m) : labelled(f.label ?? f.key, control, m, HINTS[f.key]);
}

function rowHtml(row, i, many) {
  const m = (key) => `rows.${i}.${key}`;
  const o = (label) => ({ field: `schedule.${i}`, more: `aria-label="${label}, time ${i + 1}"` });
  const kind = kindOf(row);
  const parts = [select(m('kind'), kind, KINDS, o('How often'))];
  if (kind === 'cron') parts.push(input(m('expr'), row.expr, { ...o('Cron'), cls: 'mono', more: `${o('Cron').more} placeholder="0 9 * * 1-5"` }));
  else if (kind === 'once') parts.push(input(m('at'), row.at, { ...o('When'), type: 'datetime-local', cls: 'mono' }));
  else if (kind === 'afterReset') {
    parts.push(
      select(m('window'), row.window, [['five_hour', '5-hour window'], ['seven_day', 'Week']], o('Which window')),
      number(m('offsetMin'), row.offsetMin, LIMITS.offsetMin, o('Minutes after')), 'min after, spread over',
      number(m('jitterMin'), row.jitterMin, LIMITS.jitterMin, o('Minutes of spread')), 'min',
    );
  } else if (kind === 'hourly') parts.push('at minute', number(m('minute'), Number(String(row.time).split(':')[1]) || 0, [0, 59], o('Minute')));
  else {
    if (kind === 'weekly') parts.push(select(m('weekday'), row.weekday, WEEKDAYS.map((d) => [d.value, d.label]), o('Day')));
    parts.push(input(m('time'), row.time, { ...o('Time'), type: 'time', cls: 'mono' }));
  }
  if (many) parts.push(`<button type="button" class="btn quiet sm push" data-act="rm-row" data-v="${i}" aria-label="Remove time ${i + 1}">${ic('x')}</button>`);
  return `<div><div class="r">${parts.join('')}</div><p class="dim small" id="jf-next-${i}" style="margin-top:5px;overflow-wrap:anywhere"></p>${errHtml(`schedule.${i}`)}</div>`;
}

function formHtml(draft, extensions, open) {
  const { form } = draft;
  const ext = extensions.get(form.type);
  const fields = ext?.fields ?? [];
  const main = fields.filter((f) => !f.advanced);
  const kind = draft.id
    ? `<p class="dim small" style="margin-bottom:8px">${esc(ext?.name ?? form.type)}. The kind cannot change after the job is made.</p>`
    : `<div class="seg" role="group" aria-label="What runs" style="margin-bottom:8px">${[...extensions.values()].map((e) => (
      `<button type="button" data-act="type" data-v="${esc(e.id)}" aria-pressed="${e.id === form.type}">${esc(e.name)}</button>`)).join('')}</div>`;
  return `<span hidden data-draft="${draft.n}"></span>${labelled('Name', input('name', form.name, { more: 'placeholder="Morning tests"' }), 'name')}
<div><span class="lab">What runs</span>${kind}${main.map((f) => extHtml(f, form, main.length === 1)).join('')}</div>
<div><span class="lab">When</span><div class="panel sched">${form.rows.map((row, i) => rowHtml(row, i, form.rows.length > 1)).join('')}<div>${btn('add-row', `${ic('plus')}Another time`, { cls: 'quiet sm' })}</div></div>${errHtml('schedule')}</div>
<div class="g2">${labelled('Folder', input('cwd', form.cwd, { cls: 'mono', more: 'placeholder="/Users/me/code/my-app"' }), 'cwd')}${fields.filter((f) => f.advanced).map((f) => extHtml(f, form)).join('')}</div>
<details class="fold panel"${open ? ' open' : ''}><summary>Limits and messages <span class="dim" id="jf-limits"></span></summary><div class="g2">${
  labelled('Stop after (minutes)', number('timeoutMin', form.timeoutMin, LIMITS.timeoutMin), 'timeoutMin')}${
  labelled('Retries if it fails', number('retryCount', form.retryCount, LIMITS.retryCount), 'retryCount')}${
  labelled('Minutes before a retry', number('retryDelayMin', form.retryDelayMin, LIMITS.retryDelayMin), 'retryDelayMin')}${
  labelled('Tell me', select('notify', form.notify, NOTIFY_OPTIONS.map((o) => [o.value, TELL[o.value]?.[0] ?? o.label])), 'notify')}${
  labelled('Needs this much free', number('minHeadroomPct', form.minHeadroomPct, LIMITS.minHeadroomPct), 'minHeadroomPct', 'In percent, above your reserve.')}${
  labelled('Keeps to the budget', toggle('guard', !form.ignoreGuard), 'guard', 'Off: it starts even when little is left.')}${
  labelled('Switched on', toggle('enabled', form.enabled !== false), 'enabled', 'Off: it starts only when you say so.')}</div></details>`;
}

// ---- the form in the page ---------------------------------------------------------
/** Draws a draft into `host`. `changed()` is called after each change by the reader. */
export function createForm(host, extensions, changed) {
  let draft = null;
  let asks = new Map(); // row -> {n, timer, preview}: the newest question about its next starts

  const fields = () => extensions().get(draft.form.type)?.fields ?? [];

  function marks() {
    const said = new Map();
    for (const e of draft.errors) said.set(e.field, [...(said.get(e.field) ?? []), e.message]);
    for (const node of $$('[data-err]', host)) {
      const text = said.get(node.dataset.err)?.join(' ') ?? '';
      node.hidden = !text;
      if (node.textContent !== text) node.textContent = text;
    }
    const badRow = (field) => draft.form.rows.some((row, i) => field === `schedule.${i}` && asks.get(row)?.preview?.error);
    for (const node of $$('[data-field]', host)) {
      // The choice of a kind is never the wrong part of a schedule.
      const wrong = !/^rows\.\d+\.kind$/.test(node.dataset.m) && (said.has(node.dataset.field) || badRow(node.dataset.field));
      if (wrong) node.setAttribute('aria-invalid', 'true'); else node.removeAttribute('aria-invalid');
    }
    const fold = $('details', host);
    if (fold && $('[aria-invalid]', fold)) fold.open = true;
    $('#jf-limits', host).textContent = limitsText(draft.form);
  }

  function nexts() {
    draft.form.rows.forEach((row, i) => {
      const node = $(`#jf-next-${i}`, host);
      const asked = asks.get(row);
      const [text, wrong] = asked?.empty ? [asked.empty, false] : asked?.preview ? nextText(asked.preview) : ['Next: …', false];
      if (node.textContent !== text) node.textContent = text;
      node.style.color = wrong ? 'var(--bad)' : '';
    });
    marks();
  }

  /** Ask the server when this row starts next. Only the newest answer counts. */
  function ask(row) {
    const before = asks.get(row);
    clearTimeout(before?.timer);
    const mine = { preview: null, empty: null, timer: null };
    asks.set(row, mine);
    if ((row.kind === 'cron' && !String(row.expr).trim()) || (row.kind === 'once' && !row.at)) { mine.empty = EMPTY[row.kind]; return; }
    const jobId = draft.id ?? '';
    mine.timer = setTimeout(async () => {
      let got;
      try {
        got = await api('POST', '/api/schedule/preview', { schedules: [rowToEntry(row)], jobId });
      } catch (err) {
        // A 400 is the schedule being wrong, and only its parser can say how.
        got = err.status === 400 ? { error: err.data?.error ?? failureToast(err) } : null;
        if (!got) Object.assign(mine, { empty: 'The next starts could not be read.', again: true });
      }
      if (asks.get(row) !== mine) return;
      mine.preview = got;
      nexts();
    }, PREVIEW_MS);
    mine.timer?.unref?.();
  }

  function draw() {
    const open = !!$('details', host)?.open && $('[data-draft]', host)?.dataset.draft === String(draft.n);
    put(host, formHtml(draft, extensions(), open));
    for (const row of draft.form.rows) if (!asks.has(row)) ask(row);
    nexts();
  }

  function forget() {
    for (const { timer } of asks.values()) clearTimeout(timer);
    asks = new Map();
  }

  function show(next) {
    forget();
    draft = next;
    draw();
  }

  /** The rules of v2, on what is typed now. True when nothing is wrong. */
  function check() {
    draft.errors = validateForm(draft.form, { fields: fields() });
    marks();
    return !draft.errors.length;
  }

  function take(node) {
    const { form } = draft;
    const { m } = node.dataset;
    const value = node.type === 'checkbox' ? node.checked : node.value;
    const num = value === '' ? '' : Number(value);
    const place = m.match(/^rows\.(\d+)\.(\w+)$/);
    if (m.startsWith('params.')) form.params = { ...form.params, [m.slice(7)]: value };
    else if (m === 'guard') form.ignoreGuard = !value;
    else if (place) {
      const row = form.rows[place[1]];
      const key = place[2];
      if (key === 'kind') {
        if (value === kindOf(row)) return;
        const preset = PRESETS.some((p) => p.id === value);
        Object.assign(row, preset ? { kind: 'preset', preset: value } : { kind: value });
      } else if (key === 'minute') row.time = `00:${pad2(num || 0)}`;
      else row[key] = ['weekday', 'offsetMin', 'jitterMin'].includes(key) ? num : value;
      ask(row);
      if (key === 'kind') draw(); else nexts();
    } else form[m] = node.type === 'number' ? num : value;
    // A form that turns red while it is still being filled in is noise.
    if (draft.errors.length) check(); else marks();
    changed();
  }

  // A text field speaks with each letter; a choice, and a switch, once.
  const onChange = (ev) => {
    const node = ev.target;
    if (!node.dataset?.m) return;
    const once = node.tagName === 'SELECT' || node.type === 'checkbox';
    if (once === (ev.type === 'change')) take(node);
  };

  function onClick(ev) {
    const node = ev.target.closest('[data-act]');
    if (!node || host.disabled) return;
    const { act, v } = node.dataset;
    if (act === 'type') draft.form.type = v;
    else if (act === 'add-row') draft.form.rows.push(newRow());
    else if (act === 'rm-row') {
      const [gone] = draft.form.rows.splice(Number(v), 1);
      clearTimeout(asks.get(gone)?.timer);
      asks.delete(gone);
    } else return;
    draw();
    // What had the focus may be gone, or be another row's button now.
    if (act === 'add-row') $(`#jf-rows\\.${draft.form.rows.length - 1}\\.kind`, host)?.focus();
    if (act === 'rm-row') $('[data-act="add-row"]', host).focus();
    if (draft.errors.length) check();
    changed();
  }

  for (const name of ['input', 'change']) host.addEventListener(name, onChange);
  host.addEventListener('click', onClick);

  return {
    show,
    /** The next form may be drawn into the same node, so this one must not listen on. */
    stop() {
      forget();
      for (const name of ['input', 'change']) host.removeEventListener(name, onChange);
      host.removeEventListener('click', onClick);
    },
    check,
    /** The node of the first wrong field. */
    wrong: () => $('[aria-invalid]', host),
    /** The switch in the list was used. */
    refresh() { $('[data-m="enabled"]', host).checked = draft.form.enabled; marks(); },
    /** A start that has passed is not next any more, and one that could not be read is asked for again. */
    tick() {
      for (const row of draft.form.rows) {
        const asked = asks.get(row);
        if (asked?.again || Date.parse(asked?.preview?.next?.[0]) < Date.now()) ask(row);
      }
    },
  };
}
