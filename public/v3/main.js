// /v3 starts here: the pages, the frame, then the address.
import { onAuthState } from '../v2/api.js';
import { registerRoute, startRouter, captureTokenFromHash, onRoute } from './router.js';
import { PAGES, mountChrome, offReason, onSearch, setRoute } from './chrome.js';
import { openPalette } from './palette.js';
import { disableMutatingControls, mountTip, setDisabledReason } from './ui.js';
import dashboard from './pages/dashboard.js';
import jobs from './pages/jobs.js';
import mac from './pages/mac.js';
import projects from './pages/projects.js';
import runs from './pages/runs.js';
import sessions from './pages/sessions.js';
import settings from './pages/settings.js';
import today from './pages/today.js';

const HANDLERS = {
  today, runs, jobs, projects, mac, settings,
  sessions: (at, host) => (at.query.has('dashboard') ? dashboard(host) : sessions(at, host)),
};
for (const [key] of PAGES) registerRoute(key, HANDLERS[key]);

// While LaunchBox does not answer, everything marked data-mutating is off and says
// why. The mark is all a page has to add: the observer catches what is drawn later.
onAuthState(() => disableMutatingControls(document.body, offReason()));
new MutationObserver((records) => {
  const reason = offReason();
  if (!reason) return;
  for (const node of records.flatMap((r) => [...r.addedNodes])) {
    if (node.nodeType !== 1) continue;
    if (node.matches('[data-mutating]')) setDisabledReason(node, reason);
    disableMutatingControls(node, reason);
  }
}).observe(document.body, { childList: true, subtree: true });

onRoute(setRoute);
onSearch(openPalette);
mountTip();
captureTokenFromHash(); // before the first request, or that one goes out without the key
mountChrome();
startRouter();
