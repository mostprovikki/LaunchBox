// The Mac page (docs/design/launchbox.md): which session uses the Mac now, why, and one
// button to ask it to slow down. What to say is mac-logic.js; the numbers are lib/mac-load.js.
import { api, failureToast } from '../../v2/api.js';
import { btn, esc, put, say } from '../ui.js';
import { headline, others, rows, summary } from './mac-logic.js';

const POLL_MS = 5000;
let seen = null; // outlives a visit, so coming back shows the last answer at once

const row = (r) => `<li class="use"><div><b>${esc(r.name)}</b>${r.title ? ` <span class="dim">${esc(r.title)}</span>` : ''}<small>${esc(r.facts)}</small>${
  r.line ? `<p class="${r.line.kind === 'warn' ? 'st warn' : ''}">${esc(r.line.text)}</p>` : ''}</div>
<span class="meter" aria-hidden="true"><i class="${r.heavy ? 'warn' : ''}" style="width:${r.width.toFixed(1)}%"></i></span><span class="mono">${esc(r.share)}</span>${
  r.ask ? `<div class="do">${r.ask.off ? `<span class="dim small">${esc(r.ask.off)}</span>` : btn('ask', 'Ask to slow down', { cls: 'sm', data: { v: r.key }, writes: true })}</div>` : ''}</li>`;

function page(m, failed) {
  if (!m) return failed ? `<h1>This page could not be read</h1><p class="dim">${esc(failed)}</p>` : '<h1>Measuring the Mac</h1>';
  const { shown, quiet } = rows(m, Date.now());
  const rest = others(m);
  const list = shown.length ? `<ul class="panel">${shown.map(row).join('')}</ul>` : '';
  return `<h1>${esc(headline(m))}</h1><p class="dim" style="margin-top:8px">${esc(summary(m))}</p>${m.ready ? `
<section class="sgroup"><h3>Sessions</h3>${list}<p class="dim" style="margin-top:10px">${esc(quiet || (shown.length ? '' : 'No session is open.'))}</p></section>${
  rest.length ? `<section class="sgroup"><h3>Everything else</h3><ul class="panel">${rest.map(row).join('')}</ul></section>` : ''}` : ''}`;
}

export default function mac(_, host) {
  let gone = false;
  let failed = null;
  host.innerHTML = '<div class="set"></div>';
  const root = host.firstElementChild;
  const draw = () => put(root, page(seen, failed));

  async function load() {
    try { seen = await api('GET', '/api/v2/mac'); failed = null; } catch (err) { failed = failureToast(err); }
    if (!gone) draw();
  }

  root.addEventListener('click', async (ev) => {
    const node = ev.target.closest('[data-act="ask"]');
    if (!node || node.disabled) return;
    node.disabled = true;
    try {
      const { asked } = await api('POST', '/api/v2/mac/ask', { key: node.dataset.v });
      say(`${asked} was asked to slow down.`);
    } catch (err) {
      const why = failureToast(err); // null while the banner says it already
      if (why) say(why, 'err');
      node.disabled = false;
    }
    await load();
  });

  draw();
  load();
  const timer = setInterval(load, POLL_MS);
  timer?.unref?.();
  return () => { gone = true; clearInterval(timer); };
}
