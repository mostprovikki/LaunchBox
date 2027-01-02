// What every /v3 page draws with. The parts that are the same in v2 are v2's own.
import { $, $$, esc, disableMutatingControls, setDisabledReason } from '../v2/ui.js';
import { paint } from './paint.js';

export { $, $$, esc, disableMutatingControls, setDisabledReason };

const ICONS = {
  today: '<path d="M3 8.5 8 3.500l5 5V13H3z"/>',
  runs: '<path d="M5 3.500v9l7-4.500z"/>',
  jobs: '<circle cx="8" cy="8" r="5.500"/><path d="M8 5v3l2 1.500"/>',
  projects: '<path d="M2.500 4.500h4l1.500 1.500h5.500v6.500h-11z"/>',
  sessions: '<path d="M3 3.500h10v7H7L4.500 13v-2.500H3z"/>',
  mac: '<path d="M2.500 9.500h2.500l1.500-5 3 8 1.500-3h2.500"/>',
  settings: '<path d="M3 5h6M12 5h1M3 11h1M7 11h6"/><circle cx="10.500" cy="5" r="1.500"/><circle cx="5.500" cy="11" r="1.500"/>',
  find: '<circle cx="7" cy="7" r="4"/><path d="m10 10 3 3"/>',
  chev: '<path d="m6 4 4 4-4 4"/>',
  updown: '<path d="m5 6 3-3 3 3M5 10l3 3 3-3"/>',
  merge: '<circle cx="4.500" cy="4" r="1.500"/><circle cx="4.500" cy="12" r="1.500"/><circle cx="11.500" cy="8" r="1.500"/><path d="M4.500 5.500v5M4.500 5.500c0 2 2.500 2.500 5.500 2.500"/>',
  back: '<path d="M6 4 3 7l3 3M3 7h6.500a3 3 0 0 1 0 6H7"/>',
  fail: '<circle cx="8" cy="8" r="5.500"/><path d="M8 5v3.500M8 10.800v.1"/>',
  check: '<path d="m3.500 8.500 3 3 6-7"/>',
  x: '<path d="m4.500 4.500 7 7M11.500 4.500l-7 7"/>',
  plus: '<path d="M8 3.500v9M3.500 8h9"/>',
  pause: '<path d="M6 4v8M10 4v8"/>',
  more: '<path d="M4 8h.01M8 8h.01M12 8h.01" stroke-width="2.400"/>',
  // Not in the mock, which switches the look from its own demo bar.
  sun: '<circle cx="8" cy="8" r="2.500"/><path d="M8 2.500v1M8 12.500v1M2.500 8h1M12.500 8h1M4.100 4.100l.7.7M11.200 11.200l.7.7M4.100 11.900l.7-.7M11.200 4.800l.7-.7"/>',
  moon: '<path d="M13 9.300A5.300 5.300 0 1 1 6.700 3a4.200 4.200 0 0 0 6.300 6.300z"/>',
};
export const ic = (name) => `<svg class="i" viewBox="0 0 16 16" aria-hidden="true">${ICONS[name]}</svg>`;

export const plural = (n, one, many) => `${n} ${n === 1 ? one : many || `${one}s`}`;

const pad = (n) => String(n).padStart(2, '0');
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August',
  'September', 'October', 'November', 'December'];

/** 08:05 */
export const hm = (at) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };

/** Inside a sentence: "today 08:05", "tomorrow 08:05", a weekday within the week, then a date. */
export function mid(at, now = new Date()) {
  const d = new Date(at);
  const midnight = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  // Rounded, because a day with a clock change is not 24 hours.
  const days = Math.round((midnight(d) - midnight(new Date(now))) / 86_400_000);
  const day = days === 0 ? 'today' : days === 1 ? 'tomorrow' : days === -1 ? 'yesterday'
    : Math.abs(days) < 7 ? DAYS[d.getDay()] : `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${day} ${hm(d)}`;
}

const AGENTS = { claude: 'Claude', agy: 'Antigravity' };
/** The name an agent signs with (lib/agent-beads.js), for a person: "Claude in Editor". */
export function agentName(actor) {
  const m = /^([^:@]+)(?::([^@]*))?@(\S+)$/.exec(actor ?? '');
  return m ? `${AGENTS[m[1]] ?? m[1]} in ${m[2] || `tab ${m[3]}`}` : actor || 'Somebody';
}

export const minuteOfDay = (d = new Date()) => d.getHours() * 60 + d.getMinutes();

/** paint() with the sky of the theme that is on now. */
export function paintNow(minute) {
  const css = getComputedStyle(document.documentElement);
  return paint(minute, [0, 1, 2, 3, 4, 5].map((n) => css.getPropertyValue(`--sky-${n}`).trim()));
}

/** A button. `text` is markup; `data` becomes data-* attributes; `writes` marks a control that changes something. */
export function btn(act, text, { cls = '', data = {}, writes = false } = {}) {
  const more = Object.entries(data).map(([k, v]) => ` data-${k}="${esc(v)}"`).join('');
  return `<button type="button" class="${`btn ${cls}`.trim()}" data-act="${esc(act)}"${more}${writes ? ' data-mutating' : ''}>${text}</button>`;
}

const drawn = new WeakMap();
const keyOf = (node) => node?.id || (node?.dataset?.act ? `${node.dataset.act}:${node.dataset.v ?? ''}` : node?.getAttribute?.('href'));

// Make the children of `has` the children of `want`, and leave every node that stays where it is.
function patch(has, want) {
  const kids = [...want.childNodes]; // a list of its own: a node that is used leaves `want`
  kids.forEach((to, i) => {
    const from = has.childNodes[i];
    if (!from) has.append(to);
    else if (from.nodeName !== to.nodeName || keyOf(from) !== keyOf(to)) from.replaceWith(to);
    else if (to.nodeType !== 1) { if (from.data !== to.data) from.data = to.data; } else {
      for (const { name } of [...from.attributes]) if (!to.hasAttribute(name)) from.removeAttribute(name);
      for (const { name, value } of to.attributes) if (from.getAttribute(name) !== value) from.setAttribute(name, value);
      patch(from, to);
    }
  });
  while (has.childNodes.length > kids.length) has.lastChild.remove();
}

/**
 * Draw markup into a slot, only when it changed. The control that had the focus keeps it.
 * `keep`: change the nodes in place. For a slot that a poll draws again under the pointer: a
 * button that is made new between press and release gets no click. Not for form fields, whose
 * value is not in the markup, nor for a [data-mutating] control, which main.js switches off.
 */
export function put(host, html, { keep = false } = {}) {
  if (!host || drawn.get(host) === html) return false;
  const active = host.contains(document.activeElement) ? document.activeElement : null;
  const had = active && keyOf(active);
  drawn.set(host, html);
  if (keep) {
    const want = document.createElement('template');
    want.innerHTML = html;
    patch(host, want.content);
  } else host.innerHTML = html;
  if (had && document.activeElement !== active) $$('button,a,input,select,textarea', host).find((n) => keyOf(n) === had)?.focus({ preventScroll: true });
  return true;
}

let sayTimer = null;
/** One short message at the top. It takes v2's (text, kind, ms) too, so guardedSubmit() can call it. */
export function say(text, kind = '', ms = 4000) {
  const host = document.getElementById('toast');
  if (!host) return;
  host.innerHTML = `<div class="toast"><span>${esc(text)}</span></div>`;
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => { host.innerHTML = ''; }, ms);
  sayTimer?.unref?.();
}

/** Shows data-tip, by mouse and by keyboard: why a control is off, or what an icon means. */
export function mountTip() {
  const tip = document.getElementById('tip');
  if (!tip) return;
  let from = null;
  const hide = () => { from = null; tip.hidden = true; };
  const show = (ev) => {
    const node = ev.target.closest?.('[data-tip]');
    if (node === from) return;
    if (!node) { hide(); return; }
    from = node;
    tip.textContent = node.getAttribute('data-tip');
    tip.hidden = false;
    const at = node.getBoundingClientRect();
    const box = tip.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(at.left, window.innerWidth - box.width - 8))}px`;
    tip.style.top = `${at.top - box.height - 6 > 8 ? at.top - box.height - 6 : at.bottom + 6}px`;
  };
  document.addEventListener('pointerover', show);
  document.addEventListener('focusin', show);
  document.addEventListener('focusout', hide);
  document.addEventListener('click', hide);
}
