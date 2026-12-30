// The frame round every /v3 page: side bar, the one banner, the pause menu.
// Mounted once by main.js. Words and shapes are the mock's (docs/design/v3/mock.js:
// vSide, banner, vLayer).
import { api, onAuthState, getAuthState, failureToast, guardedSubmit } from '../v2/api.js';
import { stripe } from './paint.js';
import { $, btn, esc, hm, ic, mid, minuteOfDay, plural, put, say } from './ui.js';

export const PAGES = [
  ['today', 'Today'], ['runs', 'Runs'], ['jobs', 'Jobs'],
  ['projects', 'Projects'], ['sessions', 'Sessions'], ['mac', 'Mac'], ['settings', 'Settings'],
];

const POLL_MS = 15_000;

// The last answer of each read. null means never read, and is drawn as nothing:
// a count of 0 or a budget of 0% would be a claim.
const seen = { needs: null, overview: null, pause: null, guards: null, mac: null, at: null };
let route = 'today';
let menuAt = null; // when the pause menu was opened, or null
let search = null;

/** Why a control that writes is off, or null when it is not. */
export function offReason(state = getAuthState()) {
  if (state === 'unreachable') return 'LaunchBox is not answering.';
  if (state === 'token_invalid') return 'This page is signed out.';
  return null;
}

/** Today reports its own fresh count, so the side bar never lags it. */
export function setNeedCount(n) {
  seen.needs = Number.isFinite(n) ? n : null;
  draw();
}

/** What the search button and Cmd+K open. */
export function onSearch(fn) { search = fn; }

export function setRoute(name) {
  route = name;
  menuAt = null;
  document.title = `${PAGES.find(([k]) => k === name)?.[1] ?? 'Today'} · LaunchBox`;
  draw();
}

const live = () => seen.overview?.running?.runs?.length ?? 0;

// The window that keeps new work from starting: over its line, while the guard is on.
// With two of them, the one that ends last.
function usedUp() {
  const h = seen.overview?.headroom;
  if (!h?.available || !h.guard?.enforcing) return null;
  return h.windows
    .filter((w) => !w.unknown && w.percent >= w.reservePct)
    .sort((a, b) => Date.parse(b.resetsAt ?? 0) - Date.parse(a.resetsAt ?? 0))[0] ?? null;
}

const clockOrDay = (iso) => mid(iso).replace(/^today /, '');

function stateNow() {
  const auth = getAuthState();
  if (auth) return ['fail', auth === 'token_invalid' ? 'Signed out' : 'Not answering'];
  const p = seen.pause;
  if (!p) return ['unknown', 'Not known'];
  if (p.mode !== 'off') return ['warn', p.until ? `Paused until ${clockOrDay(p.until)}` : 'Paused'];
  const w = usedUp();
  if (w) return ['warn', w.resetsAt ? `Waits until ${clockOrDay(w.resetsAt)}` : 'Waits for the reset'];
  return ['ok', 'On schedule'];
}

const isDark = () => document.documentElement.dataset.theme === 'dark';

function budget() {
  const h = seen.overview?.headroom;
  if (route === 'today' || !h?.available) return ''; // Today has the dial
  const over = usedUp();
  const rows = [['five_hour', '5-hour window'], ['seven_day', 'This week']].map(([key, label]) => {
    const w = h.windows.find((x) => x.key === key);
    if (!w || w.unknown) return `<span class="l">${label}<b>not known</b></span>`;
    const pct = Math.max(0, Math.min(100, Number(w.percent)));
    return `<span class="l">${label}<b>${Math.round(w.percent)}%</b></span><span class="meter">`
      + `<i class="${over?.key === key ? 'warn' : ''}" style="width:${pct}%"></i><u style="left:${Number(w.reservePct)}%"></u></span>`;
  });
  return `<a class="bud" href="#settings" aria-label="Budget">${rows.join('')}</a>`;
}

function side() {
  const n = seen.needs;
  const [dot, text] = stateNow();
  const other = isDark() ? 'light' : 'dark';
  const links = PAGES.map(([key, label]) => {
    const count = key === 'today' && n ? `<span class="n hot">${n}</span>`
      : key === 'runs' && live() ? `<span class="n">${live()}</span>`
        : key === 'mac' && seen.mac?.busy ? '<span class="n">busy</span>' : '';
    return `<a href="#${key}"${route === key ? ' aria-current="page"' : ''}`
      + ` aria-label="${label}${key === 'today' && n ? `, ${n} need you` : key === 'mac' && seen.mac?.busy ? ', busy' : ''}">${ic(key)}<span class="t">${label}</span>${count}</a>`;
  });
  return `<div class="brand"><i></i><span class="t">LaunchBox</span></div>
<button type="button" class="find" data-act="search" aria-label="Search or do">${ic('find')}<span class="t">Search or do</span><kbd>⌘K</kbd></button>
<nav class="nav" aria-label="Pages">${links.join('')}</nav>
<div class="foot">${budget()}
<button type="button" class="find" style="margin:0" data-act="theme" aria-label="Switch to ${other}">${ic(other === 'dark' ? 'moon' : 'sun')}<span class="t">Switch to ${other}</span></button>
<button type="button" class="state-btn" data-act="menu" aria-haspopup="dialog" aria-expanded="${menuAt != null}" aria-label="${esc(text)}. Pause or resume"><span class="dot ${dot}"></span><span class="t nw">${esc(text)}</span>${ic('updown')}</button></div>`;
}

// One banner at a time, the worst thing first.
function banner() {
  const bar = (cls, icon, text, act) => `<div class="${`banner ${cls}`.trim()}" role="${cls ? 'status' : 'alert'}">${ic(icon)}<span>${text}</span>${act}</div>`;
  const auth = getAuthState();
  if (auth === 'token_invalid') {
    return bar('', 'fail', '<b>This page is signed out.</b> Open it again from a terminal: <span class="mono">launchbox open</span>',
      btn('copy', 'Copy', { cls: 'sm push', data: { v: 'launchbox open' } }));
  }
  if (auth === 'unreachable') {
    const said = seen.at ? ` You see what it said at ${hm(seen.at)}.` : '';
    return bar('', 'fail', `<b>LaunchBox is not answering.</b>${said} Runs may still be going.`, btn('retry', 'Try again', { cls: 'sm push' }));
  }
  const g = seen.guards;
  if (g?.ok === false) {
    // The words of renderGuardBanner() in public/v2/chrome.js.
    const files = g.changed ?? [];
    const more = files.length > 3 ? ` and ${files.length - 3} more` : '';
    const why = g.approvedAt
      ? ` LaunchBox’s own limits changed since you approved them: <span class="mono">${esc(files.slice(0, 3).join(', '))}</span>${more}.`
      : ' LaunchBox’s own limits (what a bead may read, change and merge) need your approval once.';
    // No button: a page a bead may have changed is not where its change is approved.
    return bar('', 'fail', `<b>No bead can start.</b>${why} To read and approve them, restart LaunchBox in its terminal.`, '');
  }
  const p = seen.pause;
  if (p && p.mode !== 'off') {
    const n = live();
    return bar('p', 'pause', `${p.until ? `Paused until ${mid(p.until)}.` : 'Paused.'} ${
      p.mode === 'hold' ? 'Jobs and beads do not start by themselves. You can still start a job.'
        : p.mode === 'soft' && n ? `${plural(n, 'run')} will finish the step and stop. Nothing new starts.`
          : 'Nothing starts until you resume.'}`, btn('resume', 'Resume', { cls: 'sm push', writes: true }));
  }
  return '';
}

function tomorrowAt8(from) {
  const d = new Date(from);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 8);
}

function menu() {
  if (menuAt == null) return '';
  const item = (act, v, title, text, cls = '') => `<button type="button" class="${`m ${cls}`.trim()}" data-act="${act}" data-v="${v}" data-mutating><b>${title}</b><small>${text}</small></button>`;
  const n = live();
  const on = seen.pause && seen.pause.mode !== 'off';
  const until = (at, text) => btn('pause-until', text, { cls: 'sm', data: { v: at }, writes: true });
  const h1 = menuAt + 3_600_000;
  const h3 = menuAt + 3 * 3_600_000;
  return `<div class="menu" role="dialog" aria-label="Pause or resume" style="left:12px;bottom:58px">${
    on ? item('resume', '', 'Resume', 'Jobs and beads start again')
      : item('pause', 'hold', 'Hold the schedule', 'Runs go on, and you can still start a job')
        + item('pause', 'soft', 'Pause', n ? `${plural(n, 'run')} will finish the step and stop` : 'Nothing starts, not even by hand')
        + item('pause', 'hard', 'Stop everything now', n ? `${plural(n, 'run')} will stop at once and lose the step` : 'Nothing is running', 'bad')
  }<div class="un"><span class="small dim">Pause until</span><div class="acts">${
    until(h1, hm(h1))}${until(h3, hm(h3))}${until(tomorrowAt8(menuAt).getTime(), '08:00 tomorrow')}</div></div></div>`;
}

export function draw() {
  document.documentElement.style.setProperty('--sky', stripe(minuteOfDay()));
  const main = $('#main');
  if (main) main.className = route === 'today' ? 'day' : 'striped';
  put($('#side'), side(), { keep: true });
  put($('#banner'), banner());
  put($('#layer'), menu());
}

async function poll() {
  const [today, overview, pause, guards, mac] = await Promise.allSettled([
    api('GET', '/api/v2/today'),
    api('GET', '/api/v2/overview'),
    api('GET', '/api/pause'),
    api('GET', '/api/v2/guards'),
    api('GET', '/api/v2/mac'),
  ]);
  // A read that failed keeps its last answer: the banner says so when all of them fail.
  if (today.status === 'fulfilled') { const n = today.value?.needs?.count; seen.needs = Number.isFinite(n) ? n : null; }
  if (overview.status === 'fulfilled') seen.overview = overview.value;
  if (pause.status === 'fulfilled') seen.pause = pause.value;
  if (guards.status === 'fulfilled') seen.guards = guards.value;
  seen.mac = mac.status === 'fulfilled' ? mac.value : null; // an old "busy" would be a claim
  if ([today, overview, pause, guards].some((r) => r.status === 'fulfilled')) seen.at = Date.now();
  draw();
}

function closeMenu({ focus = true } = {}) {
  if (menuAt == null) return;
  menuAt = null;
  draw();
  if (focus) $('.state-btn')?.focus();
}

async function setPause(body, done) {
  closeMenu();
  try {
    seen.pause = await api('PUT', '/api/pause', body);
    say(done);
    draw();
    await poll();
  } catch (err) {
    const msg = failureToast(err); // null while the banner says it already
    if (msg) say(msg, 'err');
  }
}

const ACTS = {
  search() { if (search) search(); else say('Search is not ready yet.'); },
  theme() {
    const next = isDark() ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('lb-theme', next); } catch { /* the choice lasts until the page closes */ }
    draw();
  },
  menu() {
    if (menuAt != null) { closeMenu(); return; }
    menuAt = Date.now();
    draw();
    $('.menu button:not(:disabled)')?.focus();
  },
  pause(v) { return setPause({ mode: v }, { hold: 'The schedule is on hold.', soft: 'Paused.', hard: 'Everything stopped.' }[v]); },
  'pause-until': (v) => setPause({ mode: 'soft', minutes: Math.max(1, Math.round((Number(v) - Date.now()) / 60_000)) }, 'Paused.'),
  resume() { return setPause({ mode: 'off' }, 'On schedule again.'); },
  async copy(v) {
    try { await navigator.clipboard.writeText(v); say(`Copied: ${v}`); } catch { say(`Could not copy. Type it: ${v}`); }
  },
  async retry() {
    await poll();
    say(offReason() ?? 'LaunchBox answers again.');
  },
};

function onClick(ev) {
  const node = ev.target.closest?.('[data-act]');
  // Only the frame's own controls: a page handles its own data-act. Asked before the
  // menu closes, because closing it draws the side bar again.
  const mine = node && !node.disabled && node.closest('#side,#banner,#layer');
  if (menuAt != null && !ev.target.closest?.('.menu,.state-btn')) closeMenu({ focus: false });
  if (mine) ACTS[node.dataset.act]?.(node.dataset.v, node);
}

function onKey(ev) {
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') { ev.preventDefault(); ACTS.search(); }
  if (ev.key === 'Escape') closeMenu();
}

/** Draw the frame and start asking. Call once. */
export function mountChrome() {
  document.addEventListener('click', onClick);
  document.addEventListener('keydown', onKey);
  onAuthState(draw); // draws now, too
  poll();
  setInterval(poll, POLL_MS);
}
