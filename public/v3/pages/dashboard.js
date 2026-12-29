// The Claude sessions dashboard in a frame, at #sessions?dashboard (claude-scheduler-bfy). It is a
// program of its own (lib/dashboard.js) with its own look: this page only gives it the room.
import { api, failureToast } from '../../v2/api.js';
import { $, btn, esc, ic, put } from '../ui.js';

const FRAME = `<div class="split" style="grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)"><div style="padding:10px 18px;border-bottom:1px solid var(--line-2)"><a class="btn quiet sm" href="#sessions">${ic('back')}Sessions</a></div><div id="d-body" style="min-height:0"></div></div>`;
const none = (title, more, button = '') => `<div class="none"><b>${title}</b>${more}${button}</div>`;

export default function dashboard(host) {
  let gone = false;
  host.innerHTML = FRAME;
  const body = $('#d-body', host);

  async function open() {
    // Its address is on this Mac only, so a phone that reaches LaunchBox cannot follow it.
    if (!['127.0.0.1', 'localhost'].includes(location.hostname)) {
      put(body, none('Only on the Mac', 'The dashboard opens on the Mac that LaunchBox runs on.'));
      return;
    }
    put(body, none('Opening the dashboard…', ''));
    try {
      const { port, path } = await api('POST', '/api/sessions-dashboard');
      if (gone) return;
      const frame = document.createElement('iframe');
      frame.title = 'Claude sessions dashboard';
      const at = new URL(`${path}?theme=${document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'}`, location.href);
      at.port = port;
      frame.src = at.href;
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox');
      frame.allow = 'clipboard-write'; // its Resume copies a command
      frame.style.cssText = 'display:block;width:100%;height:100%;border:0';
      body.textContent = '';
      body.append(frame);
    } catch (err) {
      if (!gone) put(body, none('The dashboard did not open', esc(failureToast(err) ?? 'LaunchBox is not answering.'), btn('reload', 'Try again')));
    }
  }

  const click = (e) => { if (e.target.closest('[data-act="reload"]')) open(); };
  host.addEventListener('click', click);
  open();
  return () => { gone = true; host.removeEventListener('click', click); };
}
