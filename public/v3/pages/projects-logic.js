// Projects as plain values: no page, no markup (projects.js draws and escapes). A project
// is one of GET /api/projects, a bead one of GET /api/v2/projects/:id/ready-all. The words
// are the mock's (docs/design/v3/mock.js, projects), but where the server does otherwise.
import { failureToast } from '../../v2/api.js';
import { agreement } from '../../v2/pages/triage-logic.js';
import { agentName, mid, plural } from '../ui.js';

// `error` is written by the poller on a project the owner activated, so it is one of these.
const isOn = (p) => p.state === 'active' || p.state === 'error';

/** What may be done in this state. Giving is only for a project that works: where the
 *  owner still has to activate, resume or lift a hold, that is the one decision to make. */
export function allowed(p) {
  return {
    activate: p.state === 'pending' ? 'first' : p.state === 'paused' ? 'again' : null,
    give: p.state === 'active' && !p.heldAt,
    hold: isOn(p) && !p.heldAt,
    pause: isOn(p),
    lift: !!p.heldAt,
  };
}

// ---- the list -----------------------------------------------------------------
export function groupsOf(projects) {
  const groups = [['Active', []], ['On hold or paused', []], ['Not activated', []]];
  for (const p of projects) {
    const at = !isOn(p) && p.state !== 'paused' ? 2 : p.heldAt || p.state === 'paused' ? 1 : 0;
    groups[at][1].push(p);
  }
  return groups.filter(([, list]) => list.length);
}

/** {dot, note, count}. The poller counts only the ready beads that were given. */
export function rowOf(p, now) {
  const n = p.ready?.count;
  const count = isOn(p) && Number.isFinite(n) ? `${n} given` : '';
  if (p.state === 'error') return { dot: 'error', note: 'Stopped by an error', count: '' };
  if (p.state === 'paused') return { dot: 'paused', note: 'Paused', count };
  if (!isOn(p)) return { dot: 'pending', note: 'Starts nothing until you activate it', count };
  if (p.heldAt) return { dot: 'warn', note: `On hold since ${mid(p.heldAt, now)}`, count };
  if (p.busyStreak > 0) return { dot: 'warn', note: 'Could not be read just now', count: '' };
  return { dot: 'ok', note: n == null ? 'Not looked at yet' : n ? 'Works by itself' : 'No bead given to LaunchBox', count };
}

// ---- the beads ----------------------------------------------------------------
function givenGroup(p) {
  if (p.state === 'pending') return ['Given to LaunchBox', 'nothing starts until you activate the project'];
  if (p.state === 'paused') return ['Given to LaunchBox', 'nothing starts until you resume'];
  if (p.heldAt) return ['Given to LaunchBox', 'nothing starts until you lift the hold'];
  if (p.state !== 'active') return ['Given to LaunchBox', 'nothing starts until the error is put right'];
  return ['LaunchBox will do these', 'in this order'];
}

/**
 * [{key, title, note, max, rows: [{id, title, why, act, runId}]}], without empty groups.
 * A bead stands in one group only, the first that fits. `beads` keep the order of the
 * server: it is the order of `bd ready`, and that is how the poller takes them.
 * `editable` is false when LaunchBox has no route to give a bead or take it back.
 */
export function beadGroups({ project, beads = [], taken: held = [], handed = [], running = [], editable = true, now = new Date() }) {
  const live = new Set(running.map((b) => b.id));
  const back = handed.filter((b) => !live.has(b.id));
  const taken = new Set([...live, ...back.map((b) => b.id)]);
  const rest = beads.filter((b) => !taken.has(b.id));
  const ready = (fit) => rest.filter((b) => !b.given && b.fit === fit);
  const give = editable && allowed(project).give ? 'give' : null;
  const rows = (list, act) => list.map((b) => ({ id: b.id, title: b.title, why: b.why ?? null, act, runId: b.runId ?? null }));
  const given = rest.filter((b) => b.given)
    .map((b) => ({ ...b, why: b.fit === 'you' ? `It says that it needs you${b.why ? `: ${b.why}` : ''}` : null }));
  const others = held.filter((b) => !taken.has(b.id))
    .map((b) => ({ ...b, why: `${agentName(b.holder)}${b.since ? `, since ${mid(b.since, now)}` : ''}` }));
  const [title, note] = givenGroup(project);
  return [
    { key: 'back', title: 'Handed back to you', note: '', max: 6, rows: rows(back, 'answer') },
    { key: 'running', title: 'Running', note: '', max: 6, rows: rows(running, 'watch') },
    { key: 'taken', title: 'Taken', note: 'a session works on it', max: 6, rows: rows(others, null) },
    { key: 'given', title, note, max: 6, rows: rows(given, editable ? 'take-back' : null) },
    { key: 'good', title: 'Good for LaunchBox', note: 'written so nobody has to be there', max: 6, rows: rows(ready('good'), give) },
    { key: 'unjudged', title: 'Not judged yet', note: 'check that the bead says when it is done', max: 6, rows: rows(ready('unjudged'), give) },
    { key: 'you', title: 'Need you', note: '', max: 3, rows: rows(ready('you'), null) },
  ].filter((g) => g.rows.length);
}

/** The beads of a project that were handed back, from GET /api/v2/inbox. One that left a
 *  branch is among those that wait for a merge. */
export function handedOf(inbox, projectId) {
  const left = (inbox.waiting ?? []).filter((w) => w.handedBack).map((w) => ({ ...w, kind: w.handedBack.kind }));
  return [...(inbox.handedBack ?? []), ...left].filter((b) => b.projectId === projectId && b.beadId)
    .map((b) => ({ id: b.beadId, title: b.title ?? b.beadId, why: b.kind === 'stranded' ? 'Its run ended, but it is still marked as in progress' : null }));
}

/** The beads that run now, from GET /api/jobs: a bead's job names its bead. */
export const runningOf = (jobs, projectId) => jobs
  .filter((j) => j.params?._projectId === projectId && j.params._beadId && ['running', 'queued'].includes(j.lastRun?.status))
  .map((j) => ({ id: j.params._beadId, title: j.params._beadTitle ?? j.name, runId: j.lastRun.id }));

// ---- what is wrong, and the next step -----------------------------------------
// Node says the same for a program that is not there and for a folder that is not there.
const NO_START = /could not be (?:run|spawned)\b.*\b(?:ENOENT|ENOTDIR)\b/;
const AGAIN = ['look', 'Check again'];
const SETTINGS = ['settings', 'Open Settings'];

/** The bd problem of the whole page, or null: no project works without it. */
export const bdProblem = (bd) => (bd?.error ? {
  key: 'bd', cls: 'b', title: 'bd does not start, so no project can be read.',
  text: `LaunchBox tried “${bd.path || 'bd'}”: ${bd.error}\nInstall bd, or put its path right in Settings.`, act: SETTINGS,
} : null);

/**
 * [{key, cls, title, text, act: [name, label] or null}], the worst first. `failed` is why
 * the beads were not read ({code, message}); `readAt` is when they last were.
 */
export function problemsOf({ project: p, bd = null, failed = null, readAt = null, now }) {
  const out = [];
  const add = (key, cls, title, text, act = AGAIN) => out.push({ key, cls, title, text, act });
  const config = p.configErrors?.length ? p.configErrors : failed?.code === 'no-config' ? [failed.message] : [];
  const cause = p.lastError || (failed && !['busy', 'no-config'].includes(failed.code) ? failed.message : null);
  const missing = bdProblem(bd);
  if (missing) out.push(missing);
  // Only a project that is on is read again by itself. For the others a good read of the
  // beads shows that the file is right now, whatever was stored.
  if (config.length && (isOn(p) || failed || !readAt)) {
    add('config', 'b', 'LaunchBox starts nothing here: .scheduler.json is not valid.', `${config.join('\n')}\nPut the file right. ${
      isOn(p) ? 'LaunchBox reads it again every minute.' : `It is read again when you ${p.state === 'paused' ? 'resume' : 'activate'}.`}`);
  } else if (p.config?.enabled === false) {
    add('off', 'w', 'LaunchBox starts nothing here: .scheduler.json switches it off.', 'Set "enabled" to true in that file to go on.');
  } else if (cause && !missing) {
    if (NO_START.test(cause)) {
      add('folder', 'b', 'LaunchBox cannot work in this folder.', `${p.path} was moved or deleted, or bd is gone from this Mac.\nPut the folder back, or remove the project here and add it again at its new place.`);
    } else {
      add('error', 'b', p.state === 'error' ? 'LaunchBox starts nothing here.' : 'The beads could not be read.',
        `${cause}\nPut that right.${isOn(p) ? ' LaunchBox looks again every minute.' : ''}`);
    }
  }
  if (failed?.code === 'busy' || (!failed && p.busyStreak > 0)) {
    add('busy', 'w', 'The beads could not be read just now.', `Another program is using them. LaunchBox tries again by itself; if this stays, close the other program.${
      readAt ? ` You see what was there ${mid(readAt, now)}.` : ''}`, ['reload', 'Try again']);
  }
  const claude = isOn(p) && (p.reasons ?? []).find((r) => r.startsWith('claude is not spawnable'));
  if (claude) add('claude', 'b', 'Claude does not start, so no bead can run.', `${claude}\nPut the path of Claude right in Settings.`, SETTINGS);
  for (const [i, text] of (p.warnings ?? []).entries()) add(`warning-${i}`, 'w', 'Look at this.', text, null);
  return out;
}

// ---- how it runs here ---------------------------------------------------------
// What allowedTools() in lib/run-profile.js lets the run of a bead do.
const MAY = {
  default: 'read, but change nothing',
  acceptEdits: 'edit files, and run the checks',
  auto: 'edit files and run commands',
};

/** [[label, value, isCode]] of the project's own .scheduler.json. */
export function factsOf(p, now) {
  const c = p.config ?? {};
  const mode = c.defaults?.permMode ?? 'default';
  const linked = Array.isArray(c.linkFromMain) ? c.linkFromMain : [];
  return [
    ['Claude may', MAY[mode] ?? mode, !MAY[mode]],
    ['Takes beads with the label', c.autoLabel || 'none', !!c.autoLabel],
    ['Checks', c.gates || 'none, so no merge from here', !!c.gates],
    ['At once', String(c.maxConcurrent ?? 1), true],
    ['Time limit', plural(c.defaults?.timeoutMin ?? 30, 'minute'), false],
    c.cwd && c.cwd !== '.' && ['Works in', c.cwd, true],
    linked.length && ['Also uses from your folder', linked.join(', '), true],
    ['Last looked', p.lastPollAt ? mid(p.lastPollAt, now) : 'not yet', false],
  ].filter(Boolean);
}

/** What happens to the beads that are given already; null when they were not read. */
export function startsText(n, max = 1) {
  if (n == null) return null;
  if (!n) return 'No bead is given to LaunchBox yet, so nothing starts at once.';
  if (n === 1) return '1 bead is given to LaunchBox already. It starts within a minute.';
  return `${n} beads are given to LaunchBox already. They start within a minute, ${max > 1 ? `${max} at a time` : 'one after the other'}.`;
}

// ---- what to say after an action ----------------------------------------------
const sentences = (list) => list.map((s) => s.replace(/\.?$/, '.')).join(' ');

/** After Activate or Resume. A project that is active and does nothing must say why. */
export function activeText(reply) {
  const { name, heldAt } = reply.project;
  const why = [heldAt && 'It is still on hold', ...(reply.reasons ?? []).filter((r) => !r.startsWith('on hold since'))].filter(Boolean);
  return why.length ? `${name} is active, but nothing starts yet. ${sentences(why)}` : `${name} is active.`;
}

/** After POST /api/projects/:id/poll. */
export function lookedText(r) {
  const n = r.ready?.length ?? 0;
  const started = r.started?.length ?? 0;
  if (r.skipped === true) return 'Looked again. LaunchBox starts nothing here now.';
  if (r.busy) return 'The beads could not be read just now. LaunchBox tries again by itself.';
  if (r.ok === false) return `Still not right. ${sentences(r.reasons ?? [])}`.trim();
  if (started) return `Looked again. ${plural(started, 'bead starts', 'beads start')} now.`;
  const given = `Looked again. ${n ? plural(n, 'given bead is', 'given beads are') : 'No given bead is'} ready`;
  if (r.projectHeld) return `${given}. The project is on hold.`;
  if (r.held) return `${given}. LaunchBox is paused.`;
  const why = n ? r.reasons?.[0] ?? r.skipped?.[0]?.reason : null;
  return `${given}.${why ? ` None started: ${sentences([why])}` : ''}`;
}

// ---- the second look ----
const LIMITS = { maxFiles: ['Files', 200], maxLines: ['Lines', 10_000] }; // the server's own limits
const patterns = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean);
const modelOf = (model) => (!model || model === 'default' ? null : model);

/** What is wrong with the typed rules: [field, text], or null. */
export function rulesWrong(typed) {
  for (const [key, [name, max]] of Object.entries(LIMITS)) {
    const n = Number(typed[key].trim() || 1);
    if (!Number.isInteger(n) || n < 1 || n > max) return [key, `${name}: type a whole number from 1 to ${max}, or leave it empty.`];
  }
  return null;
}

/** Only what differs from `was`. null puts a limit or the model back to the usual one. */
export function rulesChanged(was, typed) {
  const out = {};
  const always = patterns(typed.alwaysReview);
  if (JSON.stringify(always) !== JSON.stringify(was.alwaysReview ?? [])) out.alwaysReview = always;
  for (const key of Object.keys(LIMITS)) {
    const next = typed[key].trim() === '' ? null : Number(typed[key]);
    if (next !== (was[key] ?? null)) out[key] = next;
  }
  if (modelOf(typed.model) !== modelOf(was.model)) out.model = modelOf(typed.model);
  return out;
}

const VOTE = { auto: 'Claude would merge it', quick: 'Claude would ask for your OK', full: 'Claude would send it to you to review' };
const DID = { merged: 'You merged it', 'auto-merged': 'LaunchBox merged it', discarded: 'You discarded it', waiting: 'It waits for you' };

/** One row of GET .../triage/history, in words. */
export const voteText = (v) => `${VOTE[v.vote] ?? 'No vote'}. ${DID[v.ownerAction] ?? 'What you did is not known'}.`;
export const voteVerdict = (v) => ({ agrees: 'You agreed', differs: 'You did not agree' }[agreement(v.vote, v.ownerAction)] ?? '');

const REFUSED = {
  epic: 'An epic cannot be given. Give its beads instead.',
  'not-ready': 'This bead is not ready any more: something blocks it, or it is closed.',
  busy: 'The beads are in use by another program. Try again in a minute.',
  'unhold-needs-mac': 'This hold can only be lifted at the Mac.',
};

/** Why a write was not done; null while the banner says it. `done` is the verb: "removed". */
export function whyNot(err, done) {
  if (err.code === 'unreachable') return `LaunchBox did not answer, so it is not known if this was ${done}. Look again before you repeat it.`;
  // v2's words for these two name its own Submit button.
  if (err.code === 'approval_denied') return `Touch ID was cancelled. Nothing was ${done}.`;
  if (err.code === 'approval_timeout') return `Touch ID got no answer. Nothing was ${done}.`;
  return REFUSED[err.code] ?? failureToast(err);
}
