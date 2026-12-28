// /v3 starts here: the pages, the frame, then the address.
import { onAuthState } from '../v2/api.js';
import { registerRoute, startRouter, captureTokenFromHash, onRoute } from './router.js';
import { PAGES, mountChrome, offReason, setRoute } from './chrome.js';
import { disableMutatingControls, mountTip, setDisabledReason } from './ui.js';
import jobs from './pages/jobs.js';
import projects from './pages/projects.js';
import runs from './pages/runs.js';
import sessions from './pages/sessions.js';
import today from './pages/today.js';

// A page that is not built yet says its name and where the work can be done today.
const BUILT = { today, runs, jobs, projects, sessions };
const notBuilt = (key, label) => (_, host) => {
  host.innerHTML = `<div class="today"><h1>${label}</h1><p class="dim">This page is not ready yet. <a href="/#${key}">Open ${label} in the present version</a></p></div>`;
};
for (const [key, label] of PAGES) registerRoute(key, BUILT[key] ?? notBuilt(key, label));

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
mountTip();
captureTokenFromHash(); // before the first request, or that one goes out without the key
mountChrome();
startRouter();
