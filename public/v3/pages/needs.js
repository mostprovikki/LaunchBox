// The list of things that need you: one row open at a time, every action in the row.
// What a row says and offers is needs-logic.js; today.js reads the feed and mounts this.
//
// What the reader did (the open row, a typed answer, a refusal, the changes they look at)
// is kept here and not in the page, so a poll or a visit to another page loses nothing.
import { api, failureToast, guardedSubmit } from '../../v2/api.js';
import { $, $$, btn, esc, ic, mid, put, say } from '../ui.js';
import { diffLines, keyOf, nextKey, rebaseCommand, refusal, rowOf, shortBranch, versionOf } from './needs-logic.js';

const CLOSED = '-'; // the reader closed the open row: open no other by itself
const TOUCH = new Set(['merge', 'discard']); // the actions that ask for Touch ID

const enc = encodeURIComponent;
const logHref = (runId) => `#runs/${enc(runId)}`;
const beadName = (item) => item.beadId ?? shortBranch(item.branch);
const projectPath = (item) => `/api/v2/projects/${enc(item.projectId)}`;
const branchPath = (item) => `${projectPath(item)}/branches/${enc(shortBranch(item.branch))}`;
const beadPath = (item) => `${projectPath(item)}/beads/${enc(item.beadId)}`;

async function runJob(item) {
  const run = await api('POST', `/api/jobs/${enc(item.jobId)}/run`);
  // A start that a guard refused is answered with a run too, one that never ran.
  if (run?.status === 'skipped') throw new Error(`It did not start: ${run.meta?.skipReason ?? 'it is running already'}`);
  // The new run speaks for the job now. If this fails, the row only stays longer.
  await api('POST', `/api/v2/runs/${enc(item.runId)}/dismiss`).catch(() => {});
}

// act -> { send(item, answer), done(item, reply, answer) }. Everything here writes.
const WRITES = {
  merge: { send: (i) => api('POST', `${branchPath(i)}/merge`, {}), done: (i) => `Merged ${beadName(i)} into main.` },
  discard: { send: (i) => api('DELETE', branchPath(i), { force: true }), done: (i) => `Discarded the branch of ${beadName(i)}.` },
  again: {
    send: (i, answer) => (!i.beadId ? runJob(i)
      : answer ? api('POST', `${beadPath(i)}/answer`, { runId: i.runId, text: answer })
        : api('POST', `${beadPath(i)}/retry`, { runId: i.runId })),
    done: (i, _, answer) => `${i.beadId ?? i.title} runs again${answer ? ' with your answer' : ''}.`,
  },
  hold: { send: (i) => api('POST', `${beadPath(i)}/hold`), done: (i, r) => `${i.beadId} is held${r?.until ? ` until ${mid(r.until)}` : ''}.` },
  release: { send: (i) => api('POST', `${beadPath(i)}/release`, { runId: i.runId }), done: (i) => `${i.beadId} is ready again.` },
  dismiss: { send: (i) => api('POST', `/api/v2/runs/${enc(i.runId)}/dismiss`), done: () => 'Dismissed.' },
};

// A branch does not name its run: it is the newest run of its bead's job that really ran.
async function runOfBranch(item) {
  if (item.handedBack?.runId) return item.handedBack.runId;
  const { jobs } = await api('GET', '/api/jobs');
  const mine = jobs.filter((j) => item.beadId && j.params?._projectId === item.projectId && j.params._beadId === item.beadId);
  const lists = await Promise.all(mine.map((j) => api('GET', `/api/runs?job=${enc(j.id)}`)));
  return lists.flatMap((l) => l.runs).filter((r) => r.status !== 'skipped')
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0]?.id ?? null;
}

export function createNeeds() {
  const drafts = new Map(); // key -> the typed answer
  const said = new Map(); // key -> {text, version}: why the last action was refused
  const busy = new Map(); // key -> the action that waits for its answer
  const diffs = new Map(); // key -> {version, lines, cut}; lines is null while it is read
  const done = new Set(); // done here, and not yet in an answer of the server
  let open = null;
  let armed = null; // the row whose Discard was tapped once
  let keys = [];
  let items = new Map();
  let page = null; // {root, redraw, reload} of the page that is shown

  const listed = (today) => (today.needs.items ?? []).filter((i) => !done.has(keyOf(i)));
  /** How many need you, without those that were done here a moment ago. */
  const count = (today) => today.needs.count - ((today.needs.items ?? []).length - listed(today).length);

  // ---- markup ---------------------------------------------------------------
  function writer(act, key, text, cls = '') {
    const now = busy.get(key);
    if (!now) return btn(act, text, { cls, data: { v: key }, writes: true });
    // Without data-mutating: the sweep in main.js would switch it on again.
    const mine = now === act;
    const label = !mine ? text : TOUCH.has(act) ? 'Waiting for Touch ID…' : 'One moment…';
    return `<button type="button" class="${`btn ${mine ? 'wait ' : ''}${cls}`.trim()}" disabled>${label}</button>`;
  }

  function actsHtml(row, item) {
    const { key } = row;
    const diff = diffs.get(key);
    const seen = !!diff?.lines;
    // Only a branch that is simply ready is merged first. The others are looked at first.
    const look = item.kind !== 'ready-to-merge' && !seen;
    const sure = armed === key || busy.get(key) === 'discard';
    const draw = {
      merge: () => writer('merge', key, 'Merge into main', look ? '' : 'pri'),
      diff: () => btn('diff', seen ? 'Hide changes' : diff ? 'Reading…' : 'See changes', { cls: look ? 'pri' : '', data: { v: key } }),
      log: () => (item.runId ? `<a class="btn" href="${esc(logHref(item.runId))}">Open the log</a>` : btn('log', 'Open the log', { data: { v: key } })),
      copy: () => btn('copy', 'Copy the command', { cls: 'pri', data: { v: key } }),
      discard: () => writer('discard', key, sure ? 'Discard this branch' : 'Discard', sure ? 'bad armed push' : 'bad quiet push'),
      again: () => writer('again', key, 'Run again', 'pri'),
      hold: () => writer('hold', key, 'Hold for a week', 'quiet'),
      release: () => writer('release', key, 'Make it ready again', 'pri'),
      dismiss: () => writer('dismiss', key, 'Dismiss', 'quiet'),
      project: () => `<a class="btn pri" href="#projects/${esc(enc(item.projectId))}">Open the project</a>`,
    };
    const order = look && row.actions.includes('diff') ? ['diff', ...row.actions.filter((a) => a !== 'diff')] : row.actions;
    return order.length ? `<div class="acts">${order.map((a) => draw[a]()).join('')}</div>` : '';
  }

  function diffHtml(row) {
    const diff = row.actions.includes('diff') ? diffs.get(row.key) : null;
    if (!diff?.lines) return '';
    if (!diff.lines.length) return '<p class="dim">This branch changes nothing.</p>';
    const lines = diff.lines.map(([cls, text]) => (cls ? `<span class="${cls}">${esc(text)}</span>` : esc(text)));
    return `<pre class="diff" tabindex="0" id="${esc(`d-${row.key}`)}" aria-label="Changes">${lines.join('\n')}</pre>${
      diff.cut ? `<p class="dim small">cut after ${diff.lines.length} lines</p>` : ''}`;
  }

  function bodyHtml(row, item) {
    const why = said.get(row.key);
    const quote = (text) => `<div class="quote">${esc(text)}</div>`;
    return [
      row.said && quote(row.said),
      row.reasons.length && quote(row.reasons.join('\n')),
      why && `<div class="why w" role="alert">${ic('fail')}<span>${esc(why.text)}</span></div>`,
      row.text && `<p>${esc(row.text)}</p>`,
      row.checks && `<div class="checks"><span class="${row.checks[0]}">${ic(row.checks[1])}${row.checks[2]}</span><span class="mono"><span class="add">+${row.size.add}</span> <span class="del">-${row.size.del}</span></span>${
        row.triage ? `<span class="dim">${esc(row.triage)}</span>` : ''}</div>`,
      diffHtml(row),
      // The typed text is not in the markup, so typing is never a reason to draw.
      row.asks && `<label class="f"><span>Your answer</span><textarea class="ta" rows="2" id="${esc(`a-${row.key}`)}" data-answer="${esc(row.key)}" placeholder="Claude reads this before it starts again"${busy.has(row.key) ? ' readonly' : ''}></textarea></label>`,
      actsHtml(row, item),
    ].filter(Boolean).join('');
  }

  function rowHtml(item, now) {
    const row = rowOf(item, now);
    const key = esc(row.key);
    const on = row.key === open;
    return `<div class="need${on ? ' open' : ''}" data-key="${key}"><button type="button" class="nh" data-act="open" data-v="${key}" aria-expanded="${on}">${ic(row.icon)}<span style="min-width:0"><b class="cut">${esc(row.title)}</b> <small class="cut">${esc(row.sub)}</small></span><span class="kind st ${row.cls}">${row.label}</span>${ic('chev')}</button>${
      on ? `<div class="nb">${bodyHtml(row, item)}</div>` : ''}</div>`;
  }

  function clearHtml(today, now) {
    if (count(today) > 0) return ''; // something is counted and not listed: do not say "done"
    const up = today.next.blockedBy ? null : today.next.fires.find((f) => f.at && f.admitted !== false);
    return `<div class="panel needs"><div class="clear" tabindex="-1">${ic('check')}<b>You are done here</b> <p>${
      up ? `Next up: ${esc(up.jobName)}, ${mid(up.at, now)}.` : 'Come back when you want to.'}</p></div></div>`;
  }

  // ---- drawing --------------------------------------------------------------
  const host = () => (page ? $('#needs', page.root) : null);
  const rowNode = (key) => $$('[data-key]', host()).find((n) => n.dataset.key === key);

  /** The focus went with what was drawn away: back to its control, its row, or the open row. */
  function refocus(act, key) {
    const box = host();
    if (!box || (document.activeElement && document.activeElement !== document.body)) return;
    const row = rowNode(key) ?? rowNode(open);
    const again = $$('[data-act]', box).find((n) => n.dataset.act === act && n.dataset.v === key && !n.disabled);
    (again ?? $('.nh', row ?? box) ?? $('.clear', box))?.focus({ preventScroll: true });
  }

  function draw(today) {
    const box = host();
    if (!box) return;
    if (!today) { put(box, ''); return; }
    const now = Date.now();
    const list = listed(today);
    items = new Map(list.map((i) => [keyOf(i), i]));
    const next = [...items.keys()];
    for (const store of [said, diffs]) {
      for (const [key, x] of store) if (items.has(key) && x.version !== versionOf(items.get(key))) store.delete(key);
    }
    if (open === null) open = next[0] ?? null;
    else if (open !== CLOSED && !items.has(open)) open = nextKey(keys, open, next);
    if (armed !== open) armed = null;
    keys = next;

    const had = box.contains(document.activeElement) ? document.activeElement : null;
    const was = had && {
      id: had.id, act: had.dataset.act, key: had.closest('[data-key]')?.dataset.key, from: had.selectionStart, to: had.selectionEnd,
    };
    const pre = $('pre.diff', box);
    const scroll = pre && { id: pre.id, top: pre.scrollTop };

    if (!put(box, list.length ? `<div class="panel needs">${list.map((i) => rowHtml(i, now)).join('')}</div>` : clearHtml(today, now))) return;

    const typed = $('[data-answer]', box);
    if (typed) typed.value = drafts.get(typed.dataset.answer) ?? '';
    const shown = $('pre.diff', box);
    if (shown && shown.id === scroll?.id) shown.scrollTop = scroll.top;
    if (!was) return;
    const same = was.id ? [typed, shown].find((n) => n?.id === was.id) : null;
    same?.focus({ preventScroll: true });
    if (same && same === typed) typed.setSelectionRange(was.from, was.to);
    // A button that waits is off and cannot hold the focus. write() brings it back.
    if (!busy.has(was.key)) refocus(was.act, was.key);
  }

  // ---- what a control does --------------------------------------------------
  const redraw = () => page?.redraw();

  async function write(act, key) {
    const item = items.get(key);
    // One request at a time for a row: a second one could ask for Touch ID again.
    if (busy.has(key)) return;
    const answer = act === 'again' && item.beadId ? (drafts.get(key) ?? '').trim() : '';
    busy.set(key, act);
    said.delete(key);
    armed = null;
    redraw();
    let err = null;
    let reply = null;
    // No node is given: a poll may draw the row again, so the button comes from `busy`.
    const ok = await guardedSubmit(null, async () => {
      try { reply = await WRITES[act].send(item, answer); } catch (e) { err = e; throw e; }
    });
    busy.delete(key);
    if (ok) {
      done.add(key);
      drafts.delete(key);
      say(WRITES[act].done(item, reply, answer));
    } else {
      if (err.data?.noted) drafts.delete(key); // it is on the bead: a second tap must not add it again
      const text = refusal(act, err);
      if (text) said.set(key, { text, version: versionOf(item) });
    }
    redraw();
    refocus(act, key);
    // After a merge the other branches of that project are behind main, and a refusal
    // often means that this list is old.
    if (err?.code !== 'unreachable') await page?.reload();
  }

  async function showDiff(key) {
    const item = items.get(key);
    if (diffs.delete(key)) { redraw(); return; }
    const mine = { version: versionOf(item), lines: null, cut: false };
    diffs.set(key, mine);
    said.delete(key);
    redraw();
    try {
      const r = await api('GET', `${branchPath(item)}/diff`);
      Object.assign(mine, { lines: diffLines(r.patch), cut: !!r.truncated });
    } catch (err) {
      if (diffs.get(key) !== mine) return; // closed again, or a new tip
      diffs.delete(key);
      const why = failureToast(err); // null while the banner says it already
      if (why) said.set(key, { text: `The changes could not be read. ${why}`, version: mine.version });
    }
    redraw();
  }

  async function copy(key) {
    const text = rebaseCommand(items.get(key).branch);
    try { await navigator.clipboard.writeText(text); say(`Copied: ${text}`); } catch { say(`Could not copy. Type it: ${text}`); }
  }

  async function openLog(key) {
    const from = page;
    try {
      const runId = await runOfBranch(items.get(key));
      if (page !== from) return; // the reader went on to another page
      if (runId) location.hash = logHref(runId);
      else say('Its log is older than LaunchBox keeps.');
    } catch (err) {
      const why = failureToast(err);
      if (why) say(why, 'err');
    }
  }

  function toggle(key) {
    said.delete(open);
    diffs.delete(open);
    open = open === key ? CLOSED : key;
    redraw();
  }

  const READS = { diff: showDiff, copy, log: openLog };

  function onClick(ev) {
    const node = ev.target.closest('#needs [data-act]');
    if (!node || node.disabled) return;
    const { act, v: key } = node.dataset;
    if (!items.has(key)) return;
    if (act === 'open') toggle(key);
    else if (act === 'discard' && armed !== key) { armed = key; redraw(); }
    else if (WRITES[act]) write(act, key);
    else READS[act]?.(key);
  }

  function onKey(ev) {
    if (ev.key !== 'Escape' || ev.isComposing || !ev.target.closest('.need.open')) return;
    const key = open;
    toggle(key);
    $('.nh', rowNode(key))?.focus({ preventScroll: true });
  }

  function onInput(ev) {
    const key = ev.target.dataset.answer;
    if (key) drafts.set(key, ev.target.value);
  }

  /** `redraw` draws the page again, `reload` reads it again. Returns what undoes it. */
  function mount(root, { redraw: again, reload }) {
    const mine = { root, redraw: again, reload };
    page = mine;
    const listeners = [['click', onClick], ['keydown', onKey], ['input', onInput]];
    for (const [name, fn] of listeners) root.addEventListener(name, fn);
    return () => {
      for (const [name, fn] of listeners) root.removeEventListener(name, fn);
      if (page === mine) page = null;
    };
  }

  /** The server's list is new, so it knows what was done here. */
  const fresh = () => done.clear();

  return { mount, draw, count, fresh };
}
