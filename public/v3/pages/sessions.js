// Sessions: the list at the left, one session with its talk at the right
// (docs/design/v3/README.md, section 2). #sessions is the list, #sessions/<id> opens one.
//
// Like Runs, each part has its own slot, so a poll draws only what changed. The talk is
// read again only when the session's file changed, and then only its new turns are added:
// an open tool, a selection and the scroll stay.
import { api, apiBlobUrl, failureToast } from '../../v2/api.js';
import { fmtTokens } from '../../v2/pages/jobs-logic.js';
import { diffLines, filterSessions, fmtBytes, isFromJob, modelMix, pairTurns, sessionTitle, toolSummary } from '../../v2/pages/sessions-logic.js';
import { $, $$, btn, esc, ic, mid, put, say } from '../ui.js';

const POLL_MS = 8000;
const PART = 60; // how much of a talk is drawn at a time: one line or one tool each
const NARROW = '(max-width:940px)'; // where v3.css turns the side bar into icons
const FILTERS = [['all', 'All'], ['interactive', 'Yours'], ['jobs', 'LaunchBox']]; // the scopes of filterSessions()
const NO_FOLDER = 'Its folder is gone, so it cannot be resumed.';

const enc = encodeURIComponent;
const upper = (s) => s[0].toUpperCase() + s.slice(1);
const home = (path) => path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
const addressOf = (id) => `#sessions${id ? `/${enc(id)}` : ''}`;
const pathOf = (id) => `/api/sessions/${enc(id)}`;

const lastAt = (s) => s.lastTs || s.mtimeMs;
const placeOf = (s) => (s.cwdGuessed || !s.cwd ? 'a folder that is gone' : home(s.cwd));
/** Changes when the file does. */
const versionOf = (s) => `${s.mtimeMs}:${s.sizeBytes}`;

/** Why a write was not done; null while the banner says it. `done` is the verb: "deleted". */
function whyNot(err, done) {
  if (err.code === 'unreachable') return `LaunchBox did not answer, so it is not known if this was ${done}. Look again before you repeat it.`;
  // v2's words for these two name its own Submit button.
  if (err.code === 'approval_denied') return `Touch ID was cancelled. Nothing was ${done}.`;
  if (err.code === 'approval_timeout') return `Touch ID got no answer. Nothing was ${done}.`;
  return failureToast(err);
}

// ---- what outlives a visit ----------------------------------------------------
const seen = { sessions: null, root: null };
const pick = { filter: 'all', q: '', id: null };
let far = null; // {id, session}: the open session, when the list leaves it out; session is null when it is gone
let talk = null; // {id, version, items, error, shown} of the open session
let armed = null; // the session whose Delete was tapped once
let rename = null; // {id, was, text} while a name is typed
const busy = new Map(); // session id -> the action that waits for its answer
const noFolder = new Set(); // sessions that Terminal could not open: their folder was there once

const openSession = () => seen.sessions?.find((s) => s.id === pick.id) ?? (far?.id === pick.id ? far.session : null);
const folderGone = (s) => s.cwdGuessed || noFolder.has(s.id);

// ---- markup -------------------------------------------------------------------
const FRAME = `<div class="split"><div class="list"><div class="lh"><div class="top"><h1 style="font-size:var(--t-pane)">Sessions</h1><a class="btn quiet sm" href="#sessions?dashboard">Dashboard</a></div>
<input class="in" type="search" placeholder="Search names and first messages" aria-label="Search sessions"><div id="s-filter"></div></div><div class="ls"></div></div><div class="pane"></div></div>`;
const PANE = `<div class="in-pane"><div id="s-back"></div><div class="ph"><div><div id="s-name"></div><p id="s-sub"></p></div><div class="acts" id="s-acts"></div></div>
<div id="s-facts"></div><div id="s-talk"></div><div id="s-more"></div></div>`;

const bars = '<div class="sk" style="margin-top:14px;width:70%"></div><div class="sk" style="margin-top:14px;width:45%"></div>'.repeat(3);
const none = (title, more, button = '') => `<div class="none"><b>${title}</b>${more}${button}</div>`;
const again = btn('reload', 'Try again');

const filterHtml = () => `<div class="seg" role="group" aria-label="From">${FILTERS.map(([key, name]) => (
  `<button type="button" data-act="filter" data-v="${key}" aria-pressed="${key === pick.filter}">${name}</button>`)).join('')}</div>`;

/** filterSessions() looks at the first message only of a session without a name. */
function found(sessions) {
  const q = pick.q.trim().toLowerCase();
  const hits = new Set(filterSessions(sessions, { query: q, scope: pick.filter }));
  return filterSessions(sessions, { scope: pick.filter })
    .filter((s) => hits.has(s) || `${s.customTitle ?? ''}\n${s.aiTitle ?? ''}\n${s.firstPrompt ?? ''}`.toLowerCase().includes(q));
}

function rowsHtml(sessions) {
  const rows = found(sessions);
  if (!sessions.length) return none('No sessions yet', `LaunchBox reads them from ${esc(home(seen.root ?? '~/.claude/projects'))}.`);
  if (!rows.length) return none('No session matches', 'Try another word or filter.');
  return rows.map((s) => `<button type="button" class="item" data-act="session" data-v="${esc(s.id)}"${s.id === pick.id ? ' aria-current="true"' : ''}><span class="dot ${
    s.running ? 'running"' : 'paused" style="visibility:hidden"'}></span><span style="min-width:0"><b class="cut">${esc(sessionTitle(s))}</b><small class="cut">${esc(placeOf(s))}</small></span><span class="r">${
    s.running ? '<span class="st running">Running</span>' : upper(mid(lastAt(s))).slice(0, -6)}</span></button>`).join(''); // the day, without " 08:05"
}

// Without data-mutating: the sweep in main.js would switch it on again.
const off = (text, cls = '') => `<button type="button" class="${`btn ${cls}`.trim()}" disabled>${text}</button>`;

function writer(act, s, text, cls = '') {
  const now = busy.get(s.id);
  if (!now) return btn(act, text, { cls, data: { v: s.id }, writes: true });
  return now === act ? off(act === 'delete' ? 'Waiting for Touch ID…' : 'One moment…', `wait ${cls}`) : off(text, cls);
}

function actsHtml(s) {
  if (rename) {
    return writer('save', s, 'Save name', 'pri') + (busy.has(s.id) ? off('Cancel', 'quiet') : btn('cancel', 'Cancel', { cls: 'quiet', data: { v: s.id } }));
  }
  const resume = 'Resume in Terminal';
  // The server refuses all three while the file is being written.
  if (s.running) return `${off(resume, 'pri')}${off('Rename')}<span class="reason">It is running. You can resume, rename or delete it when it ends.</span>`;
  const sure = armed === s.id || busy.get(s.id) === 'delete';
  return (folderGone(s) ? off(resume, 'pri') : writer('resume', s, resume, 'pri')) + writer('rename', s, 'Rename')
    + writer('delete', s, sure ? 'Delete it for good' : 'Delete', sure ? 'bad armed' : 'bad quiet')
    + (folderGone(s) ? `<span class="reason">${NO_FOLDER}</span>` : '');
}

function factsHtml(s) {
  const models = modelMix(s.models).parts.map((m) => `${esc(upper(m.name))} <span class="mono dim">${m.pct}%</span>`).join(', ');
  const fact = (name, value, cls = '') => `<div><dt>${name}</dt><dd${cls && ` class="${cls}"`}>${value}</dd></div>`;
  return `<dl class="facts">${fact('Tokens', fmtTokens((s.tokIn ?? 0) + (s.tokOut ?? 0)), 'mono')}${fact('Models', models || 'Not known')}${
    fact('Started by', isFromJob(s) ? 'LaunchBox' : 'You')}${fact('Size', fmtBytes(s.sizeBytes), 'mono')}</dl>`;
}

/** What stands under the talk: the way to its next part, or why there is no talk. */
function moreHtml() {
  const line = (s) => `<p class="dim">${s}</p>`;
  if (!talk?.items) {
    return talk?.error != null ? line(`What was said could not be read. ${esc(talk.error)}`)
      : `${line('Reading what was said…')}<div aria-hidden="true">${bars}</div>`;
  }
  const { length } = talk.items;
  const left = length - talk.shown;
  if (!length) return line('Nothing was said in it, or its file is gone.');
  if (left <= 0) return '';
  return `<div class="acts" style="margin-top:14px">${btn('more', `Show ${Math.min(PART, left)} more`)}${left > PART ? btn('all', `Show all ${length}`, { cls: 'quiet' }) : ''}</div>`;
}

// ---- the talk -----------------------------------------------------------------
/** Turns -> what is drawn, one node each: {who, kind: 'text' | 'images' | 'tool', ...}. A file only grows, so an item keeps its place. */
function itemsOf(turns, fromJob) {
  const { resultFor, consumed } = pairTurns(turns);
  const first = turns.find((t) => t.role === 'user');
  const items = [];
  for (const t of turns) {
    if (t.role === 'user') {
      const who = fromJob && t === first ? 'LaunchBox' : 'You';
      if (t.text || !t.images?.length) items.push({ who, kind: 'text', text: t.text || t.note || '(nothing)' });
      if (t.images?.length) items.push({ who, kind: 'images', images: t.images });
    } else if (t.role === 'assistant') {
      items.push({ who: 'Claude', kind: 'text', text: t.text ?? '' });
    } else if (t.role === 'tool_use') {
      const result = resultFor.get(t.toolUseId) ?? null;
      items.push({ who: 'Claude', kind: 'tool', name: `${t.tool || 'tool'} ${toolSummary(t.tool, t.input, result)}`.trim(), input: t.input, tool: t.tool, result });
    } else if (!consumed.has(t)) {
      // A result without its call, or a kind of turn this page does not know: shown, never dropped.
      items.push(t.role === 'tool_result' ? { who: 'Claude', kind: 'tool', name: 'A result without its tool', result: t }
        : { who: 'Claude', kind: 'tool', name: String(t.role ?? 'unknown'), result: { text: JSON.stringify(t, null, 2) } });
    }
  }
  return items;
}

const shownValue = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

/** What a tool was asked and what it gave, as markup. */
function toolBody({ tool, input, result }) {
  const more = result?.toolUseResult;
  const patch = more?.structuredPatch;
  const span = (cls, text) => (cls ? `<span class="${cls}">${esc(text)}</span>` : esc(text));
  if (Array.isArray(patch) && patch.length) {
    return `<pre class="diff">${patch.flatMap((hunk) => {
      const { header, lines } = diffLines(hunk);
      return [span('t', header), ...lines.map((l) => span({ add: 'a', del: 'd' }[l.cls], l.text))];
    }).join('\n')}</pre>`;
  }
  const out = [];
  if (tool === 'Bash' && input?.command) out.push(esc(`$ ${input.command}`));
  else if (input && typeof input === 'object') out.push(...Object.entries(input).map(([k, v]) => esc(`${k}: ${shownValue(v)}`)));
  else if (input != null) out.push(esc(shownValue(input)));
  if (!result) out.push(span('t', 'No result is written down.'));
  else if (more?.stdout || more?.stderr) out.push(...[more.stdout && esc(more.stdout), more.stderr && span('d', more.stderr)].filter(Boolean));
  else if (result.text) out.push(span(result.isError ? 'd' : '', result.text));
  else if (more && typeof more === 'object' && more.stdout === undefined) out.push(esc(shownValue(more)));
  else out.push(span('t', 'It gave no output.'));
  return `<pre>${out.join('\n')}</pre>`;
}

const tools = new WeakMap(); // details -> its item. What is inside is drawn when it is opened.
function fillTool(node) {
  const item = tools.get(node);
  $('pre', node)?.remove();
  if (item && node.open) node.insertAdjacentHTML('beforeend', toolBody(item));
}

// Pasted images, read with the key. They are kept until another session is opened.
const images = new Map(); // path -> Promise of a blob: address, or of null
function forgetImages() {
  for (const p of images.values()) p.then((url) => url && URL.revokeObjectURL(url));
  images.clear();
}

function imagesNode(refs) {
  const box = document.createElement('div');
  refs.forEach((ref, n) => {
    const name = `Pasted image ${n + 1} of ${refs.length}`;
    const slot = document.createElement('p');
    slot.className = 'dim';
    slot.textContent = `${name}: loading…`;
    box.append(slot);
    const path = `${pathOf(pick.id)}/image/${enc(ref.uuid)}/${enc(ref.i)}`;
    if (!images.has(path)) images.set(path, apiBlobUrl(path).catch(() => null));
    images.get(path).then((url) => {
      if (!url) { slot.textContent = `${name} is not available.`; return; }
      const img = document.createElement('img');
      img.alt = name;
      img.src = url;
      img.style.cssText = 'display:block;max-width:100%;max-height:420px;margin-top:8px;border-radius:10px';
      slot.replaceWith(img);
    });
  });
  return box;
}

function nodeOf(item) {
  if (item.kind === 'images') return imagesNode(item.images);
  const node = document.createElement(item.kind === 'tool' ? 'details' : 'p');
  if (item.kind === 'tool') {
    node.className = 'tool';
    node.append(document.createElement('summary'));
  }
  return node;
}

/** Write an item into its node; `old` is what the node shows now. */
function fillNode(node, item, old) {
  if (item.kind === 'text' && item.text !== old?.text) node.textContent = item.text;
  if (item.kind !== 'tool') return;
  tools.set(node, item);
  if (old && item.name === old.name && !!item.result === !!old.result) return;
  $('summary', node).innerHTML = `${esc(item.name)}${item.result?.isError ? ' <span class="del">failed</span>' : ''}`;
  if (node.open) fillTool(node);
}

let painted = { host: null, talk: null, items: [], nodes: [] };

function drawTalk(host) {
  const items = talk?.items?.slice(0, talk.shown) ?? [];
  const same = painted.host === host && painted.talk === talk && painted.items.length <= items.length
    && painted.items.every((old, i) => old.who === items[i].who && old.kind === items[i].kind);
  if (!same) {
    host.textContent = '';
    painted = { host, talk, items: [], nodes: [] };
  }
  items.forEach((item, i) => {
    const old = painted.items[i];
    if (old === item) return;
    const node = painted.nodes[i] ?? nodeOf(item);
    fillNode(node, item, old);
    if (old) return;
    if (items[i - 1]?.who === item.who) {
      if (item.kind === 'text') node.style.marginTop = '8px';
      host.lastElementChild.lastElementChild.append(node);
    } else {
      host.insertAdjacentHTML('beforeend', `<div class="talk"><span>${item.who}</span><div style="min-width:0"></div></div>`);
      host.lastElementChild.lastElementChild.append(node);
    }
    painted.nodes[i] = node;
  });
  painted.items = items;
}

// ---- the page -----------------------------------------------------------------
export default function sessions({ id }, host) {
  const before = pick.id;
  if (id !== before) {
    talk = armed = rename = null;
    forgetImages();
  }
  pick.id = id;
  // Another session in the same page: the list, its scroll and the focus stay.
  const stays = !!host.firstElementChild?.matches('.split');
  if (!stays) host.innerHTML = FRAME;
  const root = host.firstElementChild;
  const [list, rows, pane, box] = ['.list', '.ls', '.pane', 'input[type=search]'].map((s) => $(s, root));
  if (box.value !== pick.q) box.value = pick.q;
  const small = window.matchMedia?.(NARROW);

  let gone = false;
  let reading = null; // the read of the list that is under way
  let old = false; // something was done here since it began: its answer is of no use
  let failed = null; // {why}: the last read of the list failed

  // ---- drawing ----
  function drawPane(narrow) {
    const s = openSession();
    if (!s) {
      const back = narrow ? `<a class="btn" data-act="back" href="#sessions">All sessions</a>` : '';
      put(pane, !pick.id ? none('Pick a session', 'What was said opens here.')
        : far?.id === pick.id ? none('This session is not here', 'It was deleted, or the address is wrong.', back)
          : failed ? none('This session could not be read', esc(failed.why), again + back)
            : `<div class="in-pane"><p class="dim">Reading the session…</p><div aria-hidden="true">${bars}</div></div>`);
      return;
    }
    if (s.running) armed = null;
    put(pane, PANE);
    const slot = (name, html) => put($(`#s-${name}`, pane), html);
    slot('back', narrow ? `<a class="btn quiet sm" data-act="back" href="#sessions" style="margin:0 0 12px -11px">${ic('back')}All sessions</a>` : '');
    // The name as it was when the field opened: a poll must not write over what is typed.
    if (slot('name', rename ? `<input class="in" id="s-in" maxlength="200" value="${esc(rename.was)}" aria-label="Session name">` : `<h2 tabindex="-1">${esc(sessionTitle(s))}</h2>`) && rename) {
      $('#s-in', pane).value = rename.text;
    }
    slot('sub', `${esc(placeOf(s))}, ${mid(lastAt(s))}`);
    slot('acts', actsHtml(s));
    slot('facts', factsHtml(s));
    drawTalk($('#s-talk', pane));
    slot('more', moreHtml());
  }

  function draw() {
    if (gone) return;
    const narrow = !!small?.matches;
    const had = root.contains(document.activeElement) ? document.activeElement : null;
    const inPane = !!had && pane.contains(had);
    put($('#s-filter', root), filterHtml());
    rows.toggleAttribute('aria-busy', false);
    if (!seen.sessions && !failed) rows.setAttribute('aria-busy', 'true');
    put(rows, seen.sessions ? rowsHtml(seen.sessions) : failed ? none('The sessions could not be read', esc(failed.why), again)
      : `<div style="padding:14px 10px"><p class="dim">Reading the sessions…</p><div aria-hidden="true">${bars}</div></div>`);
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
        got = await api('GET', '/api/sessions');
        // An address may name a session that the list leaves out.
        got.far = null;
        if (id && !got.sessions.some((s) => s.id === id)) {
          const session = await api('GET', pathOf(id)).then((r) => r.session, (err) => { if (err.status === 404) return null; throw err; });
          got.far = { id, session };
        }
        error = null;
      } catch (err) { error = err; }
    } while (old && !gone);
    if (gone) return; // the page belongs to somebody else now
    if (error) {
      const why = failureToast(error) ?? ''; // null while the banner says it already
      if (why && why !== failed?.why && seen.sessions) say(why, 'err');
      failed = { why };
      draw();
      return;
    }
    failed = null;
    Object.assign(seen, { sessions: got.sessions, root: got.root ?? null });
    far = got.far;
    draw();
    await readTalk();
  }

  // A slow answer is not asked for twice.
  function load() {
    if (!gone) reading ??= read().finally(() => { reading = null; });
    return reading;
  }

  async function readTalk() {
    const s = openSession();
    if (!s) return;
    const mine = talk ??= { id: s.id, version: null, items: null, error: null, shown: PART };
    const version = versionOf(s);
    if (mine.version === version) return;
    try {
      const { turns } = await api('GET', `${pathOf(s.id)}/conversation`);
      Object.assign(mine, { version, items: itemsOf(turns ?? [], isFromJob(s)), error: null });
    } catch (err) { mine.error = failureToast(err) ?? ''; }
    if (talk === mine) draw(); // else another session is open now
  }

  // ---- what a control does ----
  /** Sends one write for a session. True when it was done. */
  async function write(act, s, done, send) {
    if (busy.has(s.id)) return false;
    busy.set(s.id, act);
    armed = null;
    draw();
    let ok = false;
    try {
      await send();
      ok = true;
    } catch (err) {
      if (act === 'resume' && /not an existing directory/.test(err.message)) noFolder.add(s.id);
      const why = noFolder.has(s.id) && act === 'resume' ? NO_FOLDER : whyNot(err, done);
      if (why) say(why, 'err');
    }
    busy.delete(s.id);
    old = !!reading;
    return ok;
  }

  /** The button was off while it waited, so it lost the focus to the name. */
  function refocus(act) {
    if (!gone && [document.body, $('.ph h2', pane)].includes(document.activeElement)) $(`.ph [data-act="${act}"]:not(:disabled)`, pane)?.focus({ preventScroll: true });
  }

  async function resume(s) {
    const ok = await write('resume', s, 'opened', () => api('POST', `${pathOf(s.id)}/resume`));
    if (ok) say(`Opened “${sessionTitle(s)}” in Terminal.`);
    draw();
    refocus('resume');
  }

  async function remove(s) {
    if (armed !== s.id) { armed = s.id; draw(); return; }
    const ok = await write('delete', s, 'deleted', () => api('DELETE', pathOf(s.id)));
    if (ok) {
      seen.sessions = seen.sessions?.filter((x) => x.id !== s.id) ?? null;
      say('Session deleted.');
      if (!gone) { location.hash = addressOf(null); return; }
    }
    draw();
    refocus('delete');
  }

  function openName(s) {
    rename = { id: s.id, was: sessionTitle(s), text: sessionTitle(s) };
    draw();
    $('#s-in', pane).focus();
    $('#s-in', pane).select();
  }

  function closeName() {
    rename = null;
    draw();
    refocus('rename');
  }

  async function saveName(s) {
    const mine = rename;
    const name = mine.text.trim();
    if (!name) { say('Type a name first.', 'err'); $('#s-in', pane).focus(); return; }
    if (name === mine.was) { closeName(); return; }
    let next = null;
    const ok = await write('save', s, 'renamed', async () => { next = (await api('POST', `${pathOf(s.id)}/rename`, { name })).session; });
    if (ok) {
      seen.sessions = seen.sessions?.map((x) => (x.id === s.id ? next : x)) ?? null;
      if (far?.id === s.id) far = { id: s.id, session: next };
      say('Renamed.');
    }
    if (rename !== mine) return; // another session is open now
    if (ok) closeName();
    else { draw(); $('#s-in', pane)?.focus(); }
  }

  const ACTS = {
    session(v) { location.hash = addressOf(v); },
    filter(v) { pick.filter = v; draw(); },
    reload() { load(); },
    more() { talk.shown += PART; draw(); },
    all() { talk.shown = Infinity; draw(); },
    resume: () => resume(openSession()),
    rename: () => openName(openSession()),
    cancel: closeName,
    save: () => saveName(openSession()),
    delete: () => remove(openSession()),
  };

  function onClick(ev) {
    const node = ev.target.closest('[data-act]');
    if (!node || node.disabled) return;
    const { act, v } = node.dataset;
    if (act !== 'delete' && armed) { armed = null; draw(); }
    ACTS[act]?.(v);
  }

  function onInput(ev) {
    if (ev.target.id === 's-in') { rename.text = ev.target.value; return; }
    if (ev.target !== box) return;
    pick.q = box.value;
    draw();
  }

  function onKey(ev) {
    if (ev.target.id !== 's-in' || ev.isComposing || busy.has(pick.id)) return;
    if (ev.key === 'Enter') saveName(openSession());
    if (ev.key === 'Escape') closeName();
  }

  const listeners = [['click', onClick], ['input', onInput], ['keydown', onKey]];
  for (const [name, fn] of listeners) root.addEventListener(name, fn);
  const onToggle = (ev) => { if (ev.target.matches('.tool')) fillTool(ev.target); };
  root.addEventListener('toggle', onToggle, true); // it does not bubble
  small?.addEventListener('change', draw);

  draw();
  if (before !== id) pane.scrollTop = 0;
  if (stays && small?.matches && before !== id) {
    // One of the two is hidden now, and the focus was in it.
    const row = $$('.item', rows).find((n) => n.dataset.v === before) ?? $('.item', rows);
    (id ? $('[data-act="back"]', pane) : row)?.focus({ preventScroll: true });
  }
  load();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => {
    gone = true;
    armed = null;
    rename = null;
    clearInterval(timer);
    small?.removeEventListener('change', draw);
    for (const [name, fn] of listeners) root.removeEventListener(name, fn);
    root.removeEventListener('toggle', onToggle, true);
  };
}
