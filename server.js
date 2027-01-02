import { createDashboard, DASHBOARD_FILE, DASHBOARD_PORT_OFFSET } from './lib/dashboard.js';
import express from 'express';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, dirname, isAbsolute, resolve as resolvePath } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { nodeVersionProblem } from './lib/node-version.js';
import { ensureDirs, hardenDataFiles, dbPath, dataDir, legacyDataDir, explicitDataDir, worktreesDir, PORT_BASE, env } from './lib/paths.js';
import { legacyInstallBlocks } from './lib/startup-guard.js';
import { ensureToken, tokenMatches } from './lib/token.js';
import { createApproval, APPROVAL_CODES } from './lib/approval.js';
import { createMacLoad } from './lib/mac-load.js';
import {
  openDb, createJob, listJobs, getJob, updateJob, deleteJob,
  insertRun, getRun, listRuns, lastRun, failOrphanRuns,
  getSetting, setSetting, cleanupAll, listUsageSnapshots,
  listProjects, getProject, getProjectByPath, createProject, updateProject, deleteProject,
  setProjectHold, setPhoneMayUnhold,
  getTriageSettings, setTriageMode, setTriageSettings, shadowResults, listTriage,
  listLeases, getLease, listJobsByProject, avgDeltaForJob, spendRollup, tokensByJob,
} from './lib/db.js';
import { validateJob, previewSchedule, scheduleEntries } from './lib/validate.js';
import { loadExtensions, manifest, validateFields } from './lib/extensions.js';
import { createRunner, DEFAULT_SOFT_GRACE_MS } from './lib/runner.js';
import { createScheduler } from './lib/scheduler.js';
import { createAwake, DEFAULT_RESET_LEAD_MIN } from './lib/awake.js';
import { createPauseController, PAUSE_MODES } from './lib/pause.js';
import {
  createUsageMonitor, POLL_FLOOR_SEC, DEFAULT_POLL_SEC, USAGE_SHOW_MODES,
  DEFAULT_WARN_PCT, DEFAULT_CRIT_PCT,
} from './lib/usage.js';
import { createBudgetPolicy, ASSUMED_COST_PCT, MIN_SAMPLES } from './lib/budget.js';
import { createBurst, BURST_DEFAULTS } from './lib/burst.js';
import { createBeads } from './lib/beads.js';
import { createAgentBeads } from './lib/agent-beads.js';
import { createAgentMessages } from './lib/agent-messages.js';
import { createAgentRuns } from './lib/agent-runs.js';
import { localiseGraphHtml } from './lib/beads-graph.js';
import { createWorktrees } from './lib/worktree.js';
import { fitOf, isOneLabel, isSchedulerActor } from './lib/beads.js';
import { createBranches } from './lib/branches.js';
import { branchDiff } from './lib/branch-diff.js';
import { runHooksDir } from './lib/run-profile.js';
import { guardProblem, guardStatus } from './lib/guard-files.js';
import { noteVerdict, matchesAlways, DEFAULT_CAPS, SHADOW_NEEDED } from './lib/triage-rules.js';
import { createTriage } from './lib/triage.js';
import { inboxItems, recordHold, knownBead, latestBeadRun, HOLD_DAYS, triageForTip, triageView, beadTitles } from './lib/inbox.js';
import {
  loadBeadRunSkill,
  createProjects, parseProjectConfig, pinDeclaration, rejectedConfig, CONFIG_FILE, isRefTampered, retryCapped,
  DEFAULT_POLL_SEC as BEADS_DEFAULT_POLL_SEC, POLL_FLOOR_SEC as BEADS_POLL_FLOOR_SEC,
} from './lib/projects.js';
import { next24hOf, sinceSummary, nextSummary, needsList, failedJobRuns, dismissedAt, recordDismissed, DEFAULT_SINCE_MS } from './lib/today.js';
import { startUninstall } from './lib/uninstall.js';
import { createAgents, DEFAULT_AGENT } from './lib/agents.js';
import { startRunLocks } from './lib/run-lock.js';

const ROOT = dirname(fileURLToPath(import.meta.url));
// Ceiling on one confirmed burn-down plan. A plan is a preview a human read: at
// some size that stops being true, and 200 one-shot entries on a job is already
// well past anything worth confirming in one click.
const PLAN_SLOT_MAX = 200;
// A merge-triage reviewer job belongs to the engine: no client may run or edit it.
const TRIAGE_REFUSAL = { code: 'triage-run', error: 'This is a merge-triage reviewer run that LaunchBox manages itself; it cannot be run or edited by hand.' };

// The one honest asterisk on "the scheduler never touches your checkout" (M4a
// §4a.6, decision (b) settled with the user). `bd close` appends to a git-tracked
// file, it cannot be suppressed, and the worktree does not shield the primary
// from it. Concealing that would make a completed task look like the scheduler
// had gone rogue in someone's repo, so the Projects tab states it up front.
// No backticks: this string is rendered as plain text, and markdown that never
// gets parsed just makes the one note nobody should skim look like debug output.
const AUDIT_NOTE = 'Expect .beads/interactions.jsonl to show up as modified. bd records status changes in '
  + 'that file and keeps it under git on purpose: closing a finished bead appends one line, and handing an '
  + 'unfinished one back appends two. Claiming a bead and reading the backlog append nothing. It cannot be '
  + 'turned off (there is no bd setting for it), and it lands in the repo\'s primary checkout even when the '
  + 'work itself ran in a separate worktree. The scheduler leaves those lines uncommitted and never commits '
  + 'on your behalf. If you would rather not version the audit trail at all, that is your repo\'s call: '
  + 'git rm --cached .beads/interactions.jsonl, then ignore it.';

// Settings whose value names a program the daemon will execute. Changing one is
// equivalent to replacing every job's binary at once, which is why it is gated.
// `fallback` mirrors what the write path stores when the value is blank, so that
// blanking a pinned absolute path — which silently downgrades it to a bare name
// resolved through PATH — is also treated as a change needing approval.
const executableSettings = (extensions) => [
  ...createAgents(extensions).list().map((a) => ({ key: a.program.key, label: a.label, fallback: a.program.fallback })),
  { key: 'bdPath', label: 'bd', fallback: 'bd' },
];

/**
 * Every executable-naming setting this request would actually change, whichever
 * shape it arrived in: top-level, or nested under `extensions.<id>`. Compares the
 * *effective* value the writer would store, not the raw string, so a
 * whitespace-only value that resets a pinned path still counts.
 */
function executableChanges(db, extensions, body) {
  const out = [];
  for (const { key, label, fallback } of executableSettings(extensions)) {
    const proposals = [];
    if (body && Object.hasOwn(body, key)) proposals.push(body[key]);
    for (const [extId, values] of Object.entries(body?.extensions ?? {})) {
      if (values && typeof values === 'object' && Object.hasOwn(values, key)) {
        // Only if that extension really declares the key; otherwise the
        // extensions block below rejects the request anyway.
        if (extensions.get(extId)?.settings?.some((sp) => sp.key === key)) proposals.push(values[key]);
      }
    }
    const current = getSetting(db, key, fallback) || fallback;
    for (const raw of proposals) {
      const next = String(raw ?? '').trim() || fallback;
      if (next !== current) {
        out.push({ key, label, current, next });
        break;
      }
    }
  }
  return out;
}

// The dialog sentence for a job. Names the job in typographic quotes and says
// plainly what a job IS — arbitrary commands on this machine — because that is
// what is being granted, and a user who reads only this line should still
// understand it. `permMode: auto` is called out separately because it widens
// what unattended work may do to their files.
// The name is clamped BEFORE interpolation, not by the overall dialog cap.
// Measured: an over-long name pushed the sentence past the cap and truncated it
// to "…which can run commands on thi" — losing precisely the clause that states
// what is being granted. The safety-relevant tail must never be the part that
// gets cut, so the untrusted part is what gives way.
const NAME_IN_DIALOG_MAX = 60;
// A bd issue id: `<prefix>-<suffix>`, optionally `.<n>` children. Anchored so
// nothing bd would parse as a flag or a second argument gets through.
const BEAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

const clampName = (name) => {
  const n = String(name ?? '');
  return n.length <= NAME_IN_DIALOG_MAX ? n : `${n.slice(0, NAME_IN_DIALOG_MAX - 1)}…`;
};

// The length at which beads.note() (lib/beads.js) cuts a note.
const BEAD_NOTE_MAX = 4000;

// "2026-12-29 14:05" in the Mac's own time zone.
const localMinute = (d) => {
  const two = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
};

function jobApprovalSentence(verb, job, agent) {
  const bits = [`${verb} the scheduled job “${clampName(job.name)}”`];
  bits.push(agent
    ? `which can run ${agent.label} with access to this Mac`
    : 'which can run commands on this Mac');
  if (job.params?.permMode === 'auto') bits.push('accepting file edits without asking');
  return bits.join(', ');
}

// True when the ONLY effect of an update is turning the job off, which the spec
// leaves ungated because it strictly reduces what this machine will do.
//
// ⚠️ Compares ONLY the fields validateJob rebuilds. The first version spread both
// whole objects, and `after` is a fresh object from validateJob carrying exactly
// these ten keys while `before` is a database row carrying id, createdAt,
// updatedAt and params — so the comparison was never equal, isOnlyDisabling
// always returned false, and the jobs-list toggle raised a Touch ID prompt on
// every disable. Prompting on the cheapest safe action in the app is precisely
// the reflexive-approval training the spec refuses to accept for a manual run.
const JOB_COMPARE_KEYS = [
  'name', 'type', 'cwd', 'timeoutMin', 'retryCount', 'retryDelayMin', 'notify',
];
function isOnlyDisabling(before, after) {
  if (before.enabled !== true || after.enabled !== false) return false;
  for (const k of JOB_COMPARE_KEYS) {
    if (JSON.stringify(before[k] ?? null) !== JSON.stringify(after[k] ?? null)) return false;
  }
  // Schedule and params are compared as values: a disable that also retimes the
  // job, or rewrites its command, is not "only disabling".
  if (JSON.stringify(before.schedule ?? null) !== JSON.stringify(after.schedule ?? null)) return false;
  return JSON.stringify(before.params ?? {}) === JSON.stringify(after.params ?? {});
}

// A human may activate or pause. `pending` belongs to discovery and `error` to the
// poller, so neither is settable here — accepting them would let a client
// hand-wave a project into a state the daemon uses to mean something specific.
const PROJECT_SETTABLE_STATES = ['active', 'paused'];

// One sentence per refusal. Deliberately says "nothing was saved" for the two
// recoverable cases: the frontend keeps the form filled and the user will press
// Submit again, so the copy has to make that the obvious next move.
const APPROVAL_ERROR = {
  approval_denied: 'you denied that approval, so nothing was saved',
  approval_timeout: 'the approval request timed out, so nothing was saved',
  approval_unavailable: 'the approval helper is unavailable, so this was refused rather than allowed',
  approval_busy: 'another approval is already waiting — finish that one first',
};

// How long a *failed* `bd --version` is remembered. Success is cached inside the
// adapter for the daemon's life; this exists so a missing binary doesn't mean a
// spawn attempt on every render of the Projects tab.
const BD_INFO_TTL_MS = 30_000;

// ---------------- local-only guards (M5 §5.6)
//
// The whole security model used to be the `127.0.0.1` bind, and that stops
// nothing a browser does on the user's behalf. Measured 2026-07-26 rather than
// reasoned about: a cross-origin form-style POST (`Host: evil.example.com`,
// `Content-Type: text/plain`, no body) to /api/cleanup returned 200 and deleted
// every job and run in the database, and a GET with a foreign Host returned
// /api/settings including `home`.
//
// Two guards because they stop two different attacks; neither subsumes the other.
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '::1']);

// "127.0.0.1:43400" | "localhost" | "[::1]:43400" -> bare hostname.
// Split on the LAST colon so an IPv6 literal isn't cut in half, and unwrap the
// brackets that only ever appear around one.
function hostnameOf(host) {
  if (!host) return null;
  const v = String(host).trim();
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    return end === -1 ? null : v.slice(1, end);
  }
  const colon = v.lastIndexOf(':');
  return colon === -1 ? v : v.slice(0, colon);
}

const isLoopbackHost = (host) => LOOPBACK_NAMES.has((hostnameOf(host) || '').toLowerCase());

// An Origin is a URL, not an authority, so it needs a different parse. A
// malformed one is not loopback — this is a guard, and guards fail closed.
function isLoopbackOrigin(origin, port = null) {
  try {
    // Parsed only to validate the shape and pin the scheme — an `https://127.0.0.1`
    // origin is not this app.
    if (new URL(origin).protocol !== 'http:') return false;
    // The authority is then taken from the RAW string, deliberately. Handing
    // `new URL(...).host` to isLoopbackHost looks stricter but is not: URL parsing
    // normalises `http://127.1` and `http://2130706433` to `127.0.0.1` first, so
    // the strict check never sees what was actually sent. Two different
    // definitions of "loopback" in one file is how a guard gets bypassed later.
    const authority = String(origin).replace(/^https?:\/\//i, '');
    if (!isLoopbackHost(authority)) return false;
    // Port pinned when known: `http://127.0.0.1:3000` is a different origin from
    // ours and has no business driving this API, even though its host is loopback.
    if (port == null) return true;
    const colon = authority.lastIndexOf(':');
    const sent = authority.startsWith('[')
      ? authority.slice(authority.indexOf(']') + 1).replace(/^:/, '')
      : (colon === -1 ? '' : authority.slice(colon + 1));
    return sent === String(port);
  } catch {
    return false;
  }
}

// Refuses to serve a directory containing a symlink. Shallow-recursive and run
// once at startup: the cost is a few readdirs, and the alternative is an
// unauthenticated read of anything the link points at.
function assertNoSymlinks(dir, depth = 0) {
  if (depth > 6) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) {
      throw new Error(`refusing to start: ${join(dir, e.name)} is a symlink, and `
        + 'public/ is served without authentication');
    }
    if (e.isDirectory()) assertNoSymlinks(join(dir, e.name), depth + 1);
  }
}

// 1 second: three orders of magnitude above the 1–3ms Chrome took to resend a
// timed-out POST in every measured run, and below any human round trip from
// reading the refusal toast to pressing Submit again. See `armedTimeoutReplay`.
export const APPROVAL_RESEND_WINDOW_MS = 1000;

// The CSP served with a project's bd graph page (claude-scheduler-vo4.4).
// Exported so its test asserts the SERVED value rather than a retyped copy of
// it — a retyped expectation only proves the test agrees with itself.
//
// `'unsafe-inline'` in script-src is a real weakening and is accepted ONLY
// because of what it is paired with. bd composes the graph page with its script
// INLINE, so the inline allowance cannot be dropped — only contained:
//   - `connect-src 'none'` means injected script has nowhere to send anything:
//     no fetch, no XHR, no WebSocket, no beacon. This is the load-bearing half.
//   - `default-src 'none'` + `img-src 'none'` leave no other fetch channel.
//   - `script-src 'self'` admits the vendored D3 at /v2/assets/ and nothing
//     off-box; lib/beads-graph.js has already refused any surviving origin.
//   - At the embed site (Task 5) the page sits in a sandboxed iframe with an
//     OPAQUE origin, so it cannot reach the parent DOM or read the API token.
// Net: a hostile bead title in someone else's repo can inject script here and
// reach nothing — no network, no parent document, no credential.
export const GRAPH_CSP = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'; sandbox allow-scripts";

// ------------------------------------------------ the graph frame's ticket
// claude-scheduler-vo4.8. MEASURED, not reasoned — both halves below were
// driven in Chrome on 2026-09-24 before a line of this was written.
//
// WHY A TICKET EXISTS AT ALL. The graph is delivered as a DOCUMENT, through
// `<iframe src>`, and a document navigation sends no Authorization header. So
// the frame was answered by the /api gate with 401 JSON and rendered
// `{"error":"this session key is not valid …"}` where the graph should be.
// Observed in a browser, not inferred: the frame never got an execution
// context and never requested D3.
//
// WHY NOT `srcdoc`. Fetching the page with the Bearer token already in hand
// and assigning `iframe.srcdoc` adds no auth path — but it throws the RESPONSE
// away, and the response is where the containment lives. Measured on the same
// page in the same browser: delivered as `srcdoc`, an off-origin <script> RAN
// inside the frame and a `fetch()` from inside it read a secret back out;
// delivered as a real URL under GRAPH_CSP both were refused (`script-src-elem`
// and `connect-src` violations). A <meta> policy can restore the CSP but
// cannot express `X-Content-Type-Options` at all, and covers nothing the
// parser saw before it. So the document stays a real URL.
//
// WHAT A TICKET IS. 32 random bytes bound to ONE project id, valid ONCE and
// only for GRAPH_TICKET_TTL_MS. It is not the API token and it is not a
// weaker copy of it: the only request it can authorise is a GET of that one
// project's graph document. The API token itself never enters a URL.
export const GRAPH_TICKET_TTL_MS = 30_000;
// A frame that is minted for and never loaded leaves its ticket behind. The
// cap makes that bounded rather than a slow leak; the oldest goes first.
export const GRAPH_TICKET_MAX = 32;

export function createGraphTickets({ ttlMs = GRAPH_TICKET_TTL_MS, now = () => Date.now() } = {}) {
  const live = new Map(); // ticket -> { projectId, expiresAt }
  const sweep = () => { const t = now(); for (const [k, v] of live) if (v.expiresAt <= t) live.delete(k); };
  return {
    mint(projectId) {
      sweep();
      while (live.size >= GRAPH_TICKET_MAX) live.delete(live.keys().next().value);
      const ticket = randomBytes(32).toString('hex');
      live.set(ticket, { projectId: String(projectId), expiresAt: now() + ttlMs });
      return { ticket, ttlMs };
    },
    /**
     * Single use in the strong sense: the ticket is deleted the moment it is
     * looked at, whether or not it turns out to be valid here. A replay, a
     * ticket pointed at a second project, and an expired one all fail the same
     * way — and all of them fall through to the ordinary 401.
     */
    redeem(ticket, projectId) {
      if (typeof ticket !== 'string' || !ticket) return false;
      const row = live.get(ticket);
      if (!row) return false;
      live.delete(ticket);
      if (row.expiresAt <= now()) return false;
      return row.projectId === String(projectId);
    },
    get size() { return live.size; },
  };
}

// The ONE path a ticket can open. Anchored end to end so it can never widen to
// a sibling route: the literal `/v2/projects/<one segment>/graph.html`, as the
// path reads INSIDE the `/api` mount.
const GRAPH_DOC_PATH = /^\/v2\/projects\/([^/]+)\/graph\.html$/;

// "Last visit" for the Overview spend card (claude-scheduler-btv.25) lives on
// the daemon, not in localStorage (owner, 2026-09-29). A POST more than this
// long after the previous one starts a new visit, so the old lastVisitAt
// becomes prevVisitAt; a POST inside the gap only slides lastVisitAt, so a tab
// left open and re-polling never moves "since last visit" forward.
export const VISIT_GAP_MS = 30 * 60_000;
export function nextVisit({ lastVisitAt, prevVisitAt }, nowMs) {
  const gapOpen = lastVisitAt && nowMs - Date.parse(lastVisitAt) > VISIT_GAP_MS;
  return { lastVisitAt: new Date(nowMs).toISOString(), prevVisitAt: gapOpen ? lastVisitAt : (prevVisitAt ?? null) };
}

// Merge triage, phase 1: a settled bead reaches the engine, and the engine's
// events are logged. A triage reason is untrusted text, so it is only logged.
export function wireTriage({ projects, triage, log = console }) {
  projects.events.on('settled', (e) => triage.onSettled(e));
  triage.events.on('voted', ({ branch, vote, outcome }) => log.log(`triage: ${branch} voted ${vote} → ${outcome}`));
  triage.events.on('deferred', ({ branch, why }) => log.log(`triage: ${branch} waits (${why})`));
  triage.events.on('error', ({ projectId, branch, message }) => log.error(`triage: ${branch ?? projectId} — ${message}`));
}

export function createApp({
  db, runner, scheduler, extensions, awake, usage = null, budget = null, pause = null,
  projects = null, beads = null, burst = null, sessions = null,
  // The review queue's repository half (lib/branches.js). Injectable like the
  // other optional engines so a test can hand in one pointed at a temp repo;
  // null means the routes answer 501 rather than 404 — see needBranches().
  branches = null,
  execFileFn = execFile, uninstallFn = startUninstall,
  usageRefreshFloorMs = POLL_FLOOR_SEC * 1000,
  // Injectable so a test can pin a known value; otherwise read from (or created
  // in) the data directory.
  token = null,
  // The port we are listening on, when the caller knows it. Used to pin the
  // Origin: without it any loopback port is accepted, so another local app's page
  // is indistinguishable from ours. main() passes it; a standalone app that does
  // not simply keeps the looser check.
  originPort = null,
  // Layer 2. null means the presence layer is not wired at all (a standalone app
  // or an embedding), which is distinct from the helper being missing on an
  // install that expects one — that case fails closed inside lib/approval.js.
  approval = null,
  // How long a timeout refusal stays armed to answer Chrome's automatic resend
  // without a second dialog (claude-scheduler-tki; the reasoning sits on
  // `armedTimeoutReplay` below). Injectable so a test can shrink it rather than
  // sleep through the real one.
  approvalResendWindowMs = APPROVAL_RESEND_WINDOW_MS,
  // How long a graph frame's one-time ticket stays redeemable. Injectable so a
  // test can expire one without sleeping through the real window.
  graphTicketTtlMs = GRAPH_TICKET_TTL_MS,
  // Clock for the spend rollup and visit stamps only; injectable so a test can
  // pin the 7-day boundary and the 30-minute visit gap exactly.
  clock = () => Date.now(),
  // start.mjs passes the approved copy, so a page changed on disk is not live (lib/live-check.js).
  publicDir = join(ROOT, 'public'),
  dashboard = null,
  mac = null,
  messages = null,
}) {
  const app = express();
  const agents = createAgents(extensions);
  const sessionFiles = agents.main()?.sessions;

  // Ahead of express.json and express.static both: a rebound origin must not be
  // able to read index.html either, and there is no reason to parse a body we
  // are about to reject.
  app.use((req, res, next) => {
    // DNS rebinding is what turns a read-only endpoint into exfiltration: the
    // attacker's page re-resolves its own name to 127.0.0.1, becomes
    // same-origin with us, and can then read replies rather than just fire
    // blind writes. The one thing it cannot forge is the Host it sends us.
    // Absent Host (HTTP/1.0) is rejected too — every real client sends one.
    if (!isLoopbackHost(req.headers.host)) {
      return res.status(403).json({ error: 'forbidden: this API only answers to a loopback Host' });
    }
    // Belt and braces, and it costs one header read. `null` is included
    // deliberately: that is what a sandboxed iframe sends.
    if (req.headers.origin && !isLoopbackOrigin(req.headers.origin, originPort)) {
      return res.status(403).json({ error: 'forbidden: cross-origin request' });
    }
    return next();
  });

  app.use((req, res, next) => {
    if (!MUTATING_METHODS.has(req.method)) return next();
    // The CSRF guard. A cross-origin HTML form can only send urlencoded,
    // multipart or text/plain, and a cross-origin fetch that sets
    // application/json becomes preflighted — which we never answer with CORS
    // headers, so the browser blocks it before it is sent.
    //
    // Rejecting an *unparseable body* would not have worked: the destructive
    // routes take no body at all, so a form post left req.body as {} and ran
    // anyway. The header is the signal, not the payload.
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      return res.status(415).json({ error: 'content-type must be application/json' });
    }
    return next();
  });

  // Layer 1 of docs/specs/2026-07-26-local-api-auth-design.md.
  //
  // Mounted on /api only, deliberately: index.html and the ES modules carry no
  // data of their own, and the page has to be able to load in order to present
  // the token it was handed or to explain that it has none. Gating the shell
  // too would leave a blank window with nowhere to say why.
  //
  // This is the layer that holds when the header guards above do not — a browser
  // extension with localhost permission, or a port that becomes reachable by
  // accident through a container forward, an `ssh -R`, or a VPN misconfig.
  const expectedToken = token ?? ensureToken();
  const graphTickets = createGraphTickets({ ttlMs: graphTicketTtlMs });
  app.use('/api', (req, res, next) => {
    // The graph frame (claude-scheduler-vo4.8). A one-time ticket may stand in
    // for the Bearer header, and for nothing except a GET of one project's
    // graph DOCUMENT — the one request a browser makes without headers we
    // control. Every part of it is anchored: the method, the exact path, and
    // the project id the ticket was minted against. It is checked before the
    // token comparison so the frame never needs the token; it *falls through*
    // rather than answering when there is no usable ticket, so an ordinary
    // authenticated GET of the same URL is unaffected.
    if (req.method === 'GET') {
      const m = GRAPH_DOC_PATH.exec(req.path);
      if (m) {
        let wanted = null;
        try { wanted = decodeURIComponent(m[1]); } catch { wanted = null; }
        const ticket = typeof req.query?.ticket === 'string' ? req.query.ticket : null;
        if (ticket && wanted !== null && graphTickets.redeem(ticket, wanted)) {
          // A ticket is not the token. Leaving csToken empty keeps it out of
          // the approval grace window, which is keyed to the caller's token.
          req.csToken = '';
          return next();
        }
      }
    }
    const header = String(req.headers.authorization || '');
    // RFC 7235 makes the auth scheme case-insensitive. Matching only `Bearer `
    // failed closed, so it was never a hole — but a third-party caller sending
    // `bearer` got a 401 whose copy tells them to restart the scheduler, which
    // sends them down entirely the wrong path.
    const provided = /^bearer\s/i.test(header) ? header.slice(header.indexOf(' ') + 1).trim() : '';
    // Stashed for the approval layer: the grace window is keyed to the caller's
    // token so a second client cannot ride an approval this one earned.
    req.csToken = provided;
    if (!tokenMatches(expectedToken, provided)) {
      // A distinct machine-readable code, not just prose: the frontend must
      // raise a persistent banner for this and never confuse it with an
      // approval refusal, which is recoverable by pressing Submit again.
      return res.status(401).json({
        error: 'this session key is not valid — stop the scheduler, start it again, then reopen with: launchbox open',
        code: 'token_invalid',
      });
    }
    return next();
  });

  app.use(express.json({ limit: '1mb' }));

  // serve-static (under express.static, registered below) 301-redirects a
  // directory request with no trailing slash to add one — so a bare `GET /v2`
  // would never reach 200, it would 301 to `/v2/` first. This exact-path route
  // has to run *before* the static middleware to pre-empt that redirect; it
  // matches only the literal string `/v2`, so `/v2/`, `/v2/index.html` and
  // `/v2/assets/*` are untouched and keep falling through to express.static as
  // before. Deliberately unauthenticated, same as the rest of `public/`: the
  // page has to load before it can explain a missing/invalid token.
  app.get('/v2', (req, res) => {
    res.sendFile(join('v2', 'index.html'), { root: publicDir });
  });
  // The same page as `/`; an exact route for the same reason.
  app.get('/v3', (req, res) => {
    res.sendFile(join('v3', 'index.html'), { root: publicDir });
  });

  // ------------------------------------------------------ the cutover (axg)
  // `/` is v3 since 2026-12-30 (claude-scheduler-6ei.20), and v2 stays at /v2 until
  // the owner says it can go. Unconditionally: the v2Default flag and its Touch ID switch
  // went with the old UI (claude-scheduler-axg.4). A stale `v2Default` row in
  // an old DB is simply never read. `/v1` links must fail loudly rather than
  // 404 or half-load a page whose files are being deleted, so it answers 410
  // with a pointer to `/`.
  //
  // Ahead of express.static, which would otherwise answer
  // `/` first (404, now that public/ holds no index). Only the literal root is matched.
  app.get('/', (req, res) => {
    res.sendFile(join('v3', 'index.html'), { root: publicDir });
  });

  app.get('/v1', (req, res) => {
    res.status(410).type('html').send(
      '<!doctype html><meta charset="utf-8"><title>Gone</title>'
      + '<p>The old scheduler UI has been retired. LaunchBox is at <a href="/">/</a>.</p>',
    );
  });

  // `public/` is the one unauthenticated surface, and express.static does no
  // realpath containment — a symlink dropped in there by a build step, a package
  // manager or a stray `ln -s` would be followed straight out of the root and
  // served to anyone who can reach the port. There are none today; this makes that
  // a checked property rather than a hope.
  assertNoSymlinks(publicDir);
  app.use(express.static(publicDir));

  // ---------------- Layer 2: human presence on high-power actions
  //
  // Each refusal has its own status AND its own machine-readable code, because
  // the frontend must respond differently: a denial or timeout is recoverable by
  // pressing Submit again (and must leave the form filled), while an unavailable
  // helper needs a reinstall.
  const APPROVAL_STATUS = {
    approval_denied: 403,
    // claude-scheduler-hn2: was 408. 408 means "the client took too long to
    // SEND its request", which is not what happened — the SERVER took too
    // long waiting for a human. Worse, RFC 7231 §6.5.7 reads a 408 on a
    // persistent connection as "the server is closing this idle connection",
    // so a client is entitled to presume the request unprocessed and resend
    // it — see the note below. 409 (already used for approval_busy) states
    // the true condition — a refusal, not a transport problem — and carries
    // no such retry semantics.
    approval_timeout: 409,
    approval_unavailable: 503,
    approval_busy: 409,
  };

  // ---- The phantom second sheet (claude-scheduler-tki / claude-scheduler-hn2)
  //
  // Chrome resends a request VERBATIM on a fresh connection when the response is
  // 408 and the connection it went out on came from its idle socket pool. That is
  // correct client behaviour, not a Chrome bug: RFC 7231 §6.5.7 reads a 408 on a
  // persistent connection as "the server is closing this idle connection", so the
  // request is presumed never to have been processed.
  //
  // Measured, one page fetch() through a byte-logging TCP proxy in front of a
  // sandboxed daemon (CS_APPROVAL_TIMEOUT_MS=6000, hanging helper):
  //   408, connection out of the pool      → 2 POSTs on the wire, 2 dialogs
  //   409, same pooled connection          → 1 POST, 1 dialog   (status is the lever)
  //   408, socket opened for that request  → 1 POST, 1 dialog   (pooling is the lever)
  //   408 + `Connection: close`            → still 2 POSTs      (NOT a keep-alive problem)
  // The resend arrived 1–3ms after the 408 in every run, on a brand-new socket —
  // which is itself never retried, so the doubling stops at exactly two.
  //
  // The user's cost is one action and two Touch ID sheets, i.e. being trained to
  // approve reflexively — the exact thing this layer exists to prevent. hn2 is
  // the real repair: approval_timeout now answers 409, which removes the retry
  // trigger at the source (a 409 is never presumed unprocessed). The armed replay
  // below is kept anyway — belt-and-braces for any other client with the same
  // retry heuristic — so a timeout refusal still arms ONE replay of itself, keyed
  // to the identical request, for a window far longer than that resend and far
  // shorter than a human. The resend consumes the arm and is refused with the
  // same status and no dialog; a human pressing Submit again arrives later, finds
  // nothing armed, and is prompted normally. The guard can only ever REFUSE,
  // never approve, so both outcomes still fail closed.
  const armedTimeoutReplay = new Map(); // request fingerprint → expiry (ms)
  const resendFingerprint = (req, action) => [
    req.csToken ?? '', req.method, req.originalUrl, action ?? '',
    // The resend is byte-identical, so the parsed body re-serialises identically.
    createHash('sha256').update(JSON.stringify(req.body ?? null)).digest('hex'),
  ].join('\n');

  /**
   * Ask for approval. Returns true to proceed.
   *
   * ⚠️ **Call this before performing any write.** A refusal must leave zero
   * partial state — the user's form is still filled and they will press Submit
   * again, and M4a already shipped a settings PUT that persisted one key before a
   * later check could reject the save.
   *
   * `detail` is handed to the OS untouched and is prepended with
   * "LaunchBox is trying to ", so it must read as the rest of that sentence and
   * name the specific thing being approved.
   */
  // claude-scheduler-3xc.7. A sandboxed bead run can reach loopback (the gates'
  // port binds need allowLocalBinding, which also admits connect), so the grace
  // window a human earned is never extended while any bead run is live.
  const beadRunActive = () => listRuns(db, { status: 'running', limit: 500 })
    .some((r) => getJob(db, r.jobId)?.params?._beadId);

  async function approve(req, res, { action, detail, grace = false }) {
    // Not wired (a standalone app, or an embedding) means the layer is absent,
    // exactly like the other optional deps. The *installed* fail-closed case is
    // the helper being missing, which lib/approval.js reports as unavailable.
    if (!approval) return true;

    const refuse = (code) => {
      res.status(APPROVAL_STATUS[code]).json({ error: APPROVAL_ERROR[code], code });
      return false;
    };

    // Ahead of approval.request(), so the resend never reaches the dialog queue at
    // all — reaching it and being deduplicated there would still burn a queue slot
    // and could return approval_busy for a request nobody made.
    const fp = resendFingerprint(req, action);
    const armedUntil = armedTimeoutReplay.get(fp);
    if (armedUntil !== undefined) {
      // Single shot either way: one timeout arms at most one silent replay, so a
      // client that retried twice is prompted the second time rather than being
      // refused invisibly for as long as it keeps trying.
      armedTimeoutReplay.delete(fp);
      if (armedUntil > Date.now()) return refuse('approval_timeout');
    }

    let out;
    try {
      out = await approval.request({ action, detail, grace: grace && !beadRunActive(), token: req.csToken });
    } catch (err) {
      out = { ok: false, code: 'approval_unavailable', message: err?.message ?? String(err) };
    }
    if (out?.ok) return true;
    const code = APPROVAL_CODES.includes(out?.code) ? out.code : 'approval_unavailable';
    if (code === 'approval_timeout') {
      // Swept here rather than on a timer: the map only ever grows on a refusal,
      // and an unreferenced daemon should not hold an interval open for this.
      const now = Date.now();
      for (const [k, exp] of armedTimeoutReplay) if (exp <= now) armedTimeoutReplay.delete(k);
      armedTimeoutReplay.set(fp, now + approvalResendWindowMs);
    }
    return refuse(code);
  }

  // main() passes the same policy the runner admits against; a standalone app
  // (tests, embedding) gets an equivalent one so the settings routes still read
  // and write the same keys.
  const policy = budget ?? createBudgetPolicy({ db, usage });

  // The live window list constrains which window an afterReset entry may anchor
  // to; null (no monitor, or nothing probed yet) means validate falls back to the
  // known windows rather than rejecting the job.
  const windows = () => usage?.snapshot()?.windows ?? null;

  // lib/runner.js's overlap guard (createRunner's start()) inserts a
  // zero-duration `skipped` run the instant a job fires while its own
  // previous run is still active — correct (the pinned "already-running
  // wins, no skipReason" behaviour, see tests/api.test.js's soft-pause test —
  // do not re-judge that here). But that stub's createdAt is *later* than the
  // real run's, so a plain "most recent by createdAt" reports the job's state
  // as `skipped` while it is genuinely still running — which hid the Jobs
  // tab's wind-down (⤓) and stop (■) controls behind a stale row and offered
  // ▶ instead (claude-scheduler-3ut). An actually-active run always wins.
  const activeRunFor = (jobId) => listRuns(db, { jobId, status: 'running', limit: 1 })[0]
    ?? listRuns(db, { jobId, status: 'queued', limit: 1 })[0]
    ?? null;

  const decorate = (job) => ({
    ...job,
    nextFire: scheduler.nextFire(job.id),
    // skipReason rides along so the jobs list can say *why* the last fire didn't
    // run without fetching the run's meta separately.
    lastRun: (({ id, status, finishedAt, startedAt, meta } = {}) => (id
      ? { id, status, finishedAt, startedAt, skipReason: meta?.skipReason ?? null }
      : null))(activeRunFor(job.id) ?? lastRun(db, job.id) ?? {}),
  });

  app.get('/api/extensions', (req, res) => {
    res.json({ extensions: manifest(extensions) });
  });

  app.get('/api/jobs', (req, res) => {
    res.json({
      jobs: listJobs(db).map(decorate),
      running: runner.runningCount(),
      awake: awake?.status() ?? null,
      // Rides this tick so the pause banner (and its winding-down count) stays
      // live without a second poller.
      pause: pause?.status() ?? null,
    });
  });

  app.post('/api/jobs', async (req, res) => {
    const v = validateJob(req.body, extensions, { windows: windows() });
    if (!v.ok) return res.status(400).json({ errors: v.errors });
    // Validation first so an invalid payload is rejected without troubling the
    // user for a fingerprint, then approval, then the write.
    if (!await approve(req, res, {
      action: 'job.create',
      detail: jobApprovalSentence('create', v.job, agents.get(v.job.type)),
      grace: true,
    })) return;
    const job = createJob(db, v.job);
    scheduler.reload(job.id);
    awake?.refresh();
    res.status(201).json(decorate(job));
  });

  // Per-job deduped session tokens over the last N days (M5 §5.4). Declared
  // before /api/jobs/:id or "tokens" would be read as a job id. Behind the same
  // global /api token gate as its neighbours.
  app.get('/api/jobs/tokens', (req, res) => {
    const d = Number(req.query.days ?? 7);
    const days = Number.isFinite(d) && d > 0 && d <= 365 ? d : 7;
    const asOf = new Date();
    const sinceIso = new Date(asOf.getTime() - days * 86400000).toISOString();
    res.json({ asOf: asOf.toISOString(), days, byJob: tokensByJob(db, { sinceIso }) });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = getJob(db, req.params.id);
    if (!job) return res.status(404).json({ error: 'not found' });
    res.json(decorate(job));
  });

  app.put('/api/jobs/:id', async (req, res) => {
    const existing = getJob(db, req.params.id);
    if (!existing) return res.status(404).json({ error: 'not found' });
    if (existing.params?._kind === 'triage') return res.status(409).json(TRIAGE_REFUSAL);
    const merged = { ...existing, ...req.body, params: { ...existing.params, ...(req.body?.params ?? {}) } };
    // Toggling enabled on an existing once-job whose time passed: allow disable, block enable.
    const v = validateJob(merged, extensions, { windows: windows() });
    if (!v.ok && !(req.body.enabled === false)) return res.status(400).json({ errors: v.errors });
    // Turning a job OFF strictly reduces what this machine will do, so it is not
    // gated — prompting to disable something would be theatre, and the jobs list
    // toggle is a single click.
    if (!isOnlyDisabling(existing, v.ok ? v.job : { ...existing, enabled: false })
      && !await approve(req, res, {
        action: 'job.edit',
        detail: jobApprovalSentence('change', v.ok ? v.job : existing, agents.get((v.ok ? v.job : existing).type)),
        grace: true,
      })) return;
    const job = updateJob(db, req.params.id, v.ok ? v.job : { enabled: false });
    scheduler.reload(job.id);
    awake?.refresh();
    res.json(decorate(job));
  });

  app.delete('/api/jobs/:id', async (req, res) => {
    const doomed = getJob(db, req.params.id);
    if (!doomed) return res.status(404).json({ error: 'not found' });
    // POST /api/cleanup is gated on data-loss grounds, and a token holder can
    // reach the identical end state by looping this route — so gating the bulk
    // call and not the per-row one only stopped the convenient version. No grace:
    // deletion is irreversible (the log files are unlinked) and rare, so a prompt
    // each time is the right trade.
    if (!await approve(req, res, {
      action: 'job.delete',
      detail: `delete the scheduled job “${clampName(doomed.name)}” and its run history`,
      grace: false,
    })) return;
    for (const p of deleteJob(db, req.params.id)) {
      try { unlinkSync(p); } catch {}
    }
    scheduler.reload(req.params.id);
    awake?.refresh();
    res.json({ ok: true });
  });

  // Retry one handed-back bead now (frontdesk changes, Task 8, and D12). Shared by
  // POST /api/v2/projects/:id/beads/:beadId/retry and "Run again now" on a bead's
  // job. Order: the refusals the server can decide itself (state, hold, pause,
  // the bead's newest run) all come before pollProject, so no bd call has run
  // when one of them refuses. Only then pollProject, with `only` and
  // `capOverride`, which keeps every other guard of the normal path.
  // `runId`, when given, must still be the newest run (the card the owner saw).
  const refusal = (status, code, error) => ({ status, body: { code, error } });
  async function retryBead(projectId, beadId, { runId = null } = {}) {
    const project = getProject(db, projectId);
    if (!project) return refusal(404, 'project-not-active', 'project no longer exists');
    if (project.state !== 'active' && project.state !== 'error') {
      return refusal(409, 'project-not-active', `project is ${project.state}; only an active project starts beads`);
    }
    if (project.heldAt) return refusal(409, 'project-held', `project is on hold since ${project.heldAt}`);
    if (pause?.blocksSchedule()) return refusal(409, 'paused', `scheduling is paused (${pause.mode()})`);
    const latest = latestBeadRun(db, project.id, beadId);
    if (latest?.beadOutcome === 'stranded') return refusal(409, 'stranded', 'this bead is stranded; its work may be done, so it stays a job for the Mac');
    if (latest?.beadOutcome !== 'handed-back') return refusal(409, 'not-handed-back', 'this bead is not waiting after a hand-back');
    if (runId !== null && latest.runId !== runId) return refusal(409, 'changed', 'this bead has a newer run than the one you saw');
    if (!projects || !beads) return refusal(501, 'unavailable', 'project task sources are not available in this instance');
    const r = await projects.pollProject(project.id, { only: beadId, capOverride: true });
    const started = r.started?.[0];
    if (started) {
      return { status: 200, body: { ok: true, projectId: project.id, beadId, runId: started.runId, jobId: started.jobId, capOverridden: !!started.capOverridden } };
    }
    const why = r.refusal ?? { code: 'refused', reason: 'nothing was started' };
    return refusal(why.code === 'busy' ? 503 : 409, why.code, why.reason);
  }

  // `force` is the confirmed override of a soft pause — the UI asks first.
  app.post('/api/jobs/:id/run', (req, res) => {
    const job = getJob(db, req.params.id);
    if (!job) return res.status(404).json({ error: 'not found' });
    if (job.params?._kind === 'triage') return res.status(409).json(TRIAGE_REFUSAL);
    // A bead started by hand takes the retry-now path (D12): the same hold, pause,
    // cap, lease, claim, re-read and budget guards, and the same refusal codes.
    // No runId is asked for: this click is on the job, not on one hand-back the
    // owner saw. A double click is still safe, because the first start makes the
    // newest run a running one, and the second then finds no hand-back.
    if (job.params?._beadId && job.params?._projectId) {
      return retryBead(job.params._projectId, job.params._beadId, { runId: typeof req.body?.runId === 'string' ? req.body.runId : null }).then(
        (out) => {
          if (out.status !== 200) return res.status(out.status).json(out.body);
          const { ok: _ok, projectId: _p, beadId: _b, runId, jobId: _j, ...extra } = out.body;
          res.status(202).json({ ...(getRun(db, runId) ?? { id: runId }), ...extra });
        },
        (err) => res.status(500).json({ error: err?.message ?? String(err), code: 'error' }),
      );
    }
    res.status(202).json(runner.start(job, 'manual', 0, { force: !!req.body?.force }));
  });

  app.post('/api/runs/:id/kill', (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: 'not found' });
    if (!['running', 'queued'].includes(run.status)) return res.status(409).json({ error: 'run is not active' });
    const killed = runner.kill(run.id);
    if (!killed) return res.status(409).json({ error: 'run is not active' });
    res.status(202).json(killed);
  });

  // The soft counterpart to /kill: ask this run to wind down at its next safe
  // point. 202 because it is a request — the run keeps going until it reaches one.
  app.post('/api/runs/:id/stop', (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: 'not found' });
    if (!['running', 'queued'].includes(run.status)) return res.status(409).json({ error: 'run is not active' });
    const stopped = runner.requestStop(run.id, { reason: 'stop requested' });
    if (!stopped) return res.status(409).json({ error: 'run is not active' });
    res.status(202).json(stopped);
  });

  // Extension-defined per-run actions (e.g. claude's "Resume in Terminal").
  app.post('/api/runs/:id/actions/:actionId', async (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: 'not found' });
    const job = getJob(db, run.jobId);
    if (!job) return res.status(404).json({ error: 'job gone' });
    const action = extensions.get(job.type)?.runActions?.find((a) => a.id === req.params.actionId);
    if (!action) return res.status(404).json({ error: 'unknown action' });
    // A reviewer run holds branch text; resuming it would reopen that session outside the read-only profile.
    if (job.params?._kind === 'triage') return res.status(409).json(TRIAGE_REFUSAL);
    if (action.requiresRunMeta && !run.meta?.[action.requiresRunMeta]) {
      return res.status(400).json({ error: `run has no ${action.requiresRunMeta}` });
    }
    try {
      const result = await action.exec({ run, job, db, setting: (k, d) => getSetting(db, k, d), execFileFn });
      res.json(result ?? { ok: true });
    } catch (err) {
      res.status(500).json({ error: String(err.message || err) });
    }
  });

  app.get('/api/runs', (req, res) => {
    res.json({ runs: listRuns(db, { jobId: req.query.job, status: req.query.status, limit: Number(req.query.limit) || 100 }) });
  });

  app.get('/api/runs/:id/log', (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: 'not found' });
    res.type('text/plain').send(run.logPath && existsSync(run.logPath) ? readFileSync(run.logPath, 'utf8') : '');
  });

  // There is deliberately no SSE tail route. `EventSource` cannot send an
  // `Authorization` header — its entire API is `new EventSource(url)` — so once
  // the capability token is required on /api/*, a live tail would either 401 or
  // need the token in the URL, giving the API a second auth path and putting the
  // secret in a place that leaks (history, DevTools, any future access log).
  //
  // Instead the web view is an honest snapshot: GET /api/runs/:id/log above
  // returns the whole log, and the drawer offers Refresh plus a `tail -f`
  // command for anyone who wants to follow output live in a terminal.
  // See docs/specs/2026-07-26-local-api-auth-design.md.

  // `{next, unknown}` — `unknown` means an afterReset entry whose reset time
  // isn't known yet, which is a state to report, not an error.
  app.post('/api/schedule/preview', (req, res) => {
    try {
      res.json(previewSchedule(req.body?.schedules ?? req.body?.schedule, 3, {
        windows: windows(),
        jobId: req.body?.jobId ?? '',
      }));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Pause modes. `blocking` says what the mode is actually stopping and
  // `stopping` lists runs mid-wind-down, so the UI never has to infer either from
  // the mode name.
  app.get('/api/pause', (req, res) => {
    if (!pause) return res.status(501).json({ error: 'pause controller not available' });
    res.json(pause.status());
  });

  app.put('/api/pause', (req, res) => {
    if (!pause) return res.status(501).json({ error: 'pause controller not available' });
    try {
      const out = pause.set({
        mode: req.body?.mode,
        minutes: req.body?.minutes != null ? Number(req.body.minutes) : undefined,
      });
      awake?.refresh();
      res.json(out);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  app.get('/api/awake', (req, res) => {
    if (!awake) return res.status(501).json({ error: 'awake not available' });
    res.json(awake.status());
  });

  app.put('/api/awake', (req, res) => {
    if (!awake) return res.status(501).json({ error: 'awake not available' });
    try {
      res.json(awake.set({ mode: req.body?.mode, minutes: req.body?.minutes != null ? Number(req.body.minutes) : undefined }));
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });

  // Usage: read-only in M1 — nothing here influences whether a job fires.
  const usageShow = () => {
    const v = getSetting(db, 'usageShow', 'banner');
    return USAGE_SHOW_MODES.includes(v) ? v : 'banner';
  };
  const usageWarnPct = () => Number(getSetting(db, 'usageWarnPct', DEFAULT_WARN_PCT)) || DEFAULT_WARN_PCT;
  const usageCritPct = () => Number(getSetting(db, 'usageCritPct', DEFAULT_CRIT_PCT)) || DEFAULT_CRIT_PCT;

  // A snapshot of "nothing known yet" rather than null: the client renders the
  // same shape whether or not the first probe has landed.
  const pendingSnapshot = () => ({
    capturedAt: null, checkedAt: null, ok: null, error: null, stale: null,
    available: null, subscriptionType: null, windows: {}, buckets: [],
    ...(usage ? { pollSec: usage.status().pollSec, nextPollAt: usage.status().nextPollAt } : {}),
  });

  const usageBody = () => ({
    ...(usage?.snapshot() ?? pendingSnapshot()),
    display: usageShow(),
    warnPct: usageWarnPct(),
    critPct: usageCritPct(),
  });

  app.get('/api/usage', (req, res) => {
    if (!usage) return res.status(501).json({ error: 'usage monitor not available' });
    res.json(usageBody());
  });

  // Throttled to the poll floor: a UI with a refresh button must not become a
  // way to hammer the endpoint the floor exists to protect.
  let lastForcedAt = 0;
  app.post('/api/usage/refresh', async (req, res) => {
    if (!usage) return res.status(501).json({ error: 'usage monitor not available' });
    const since = Date.now() - lastForcedAt;
    if (since < usageRefreshFloorMs) {
      return res.status(429).json({
        error: 'refreshed too recently',
        retryAfterSec: Math.ceil((usageRefreshFloorMs - since) / 1000),
        ...usageBody(),
      });
    }
    lastForcedAt = Date.now();
    await usage.refresh();
    res.status(202).json(usageBody());
  });

  app.get('/api/usage/history', (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 2000);
    res.json({ snapshots: listUsageSnapshots(db, { limit, okOnly: req.query.okOnly === '1' }) });
  });

  // Budget guard: what it would do to a scheduled fire right now, and whether
  // it's enforcing at all. `enforcing: false` is a normal state (guard off, or
  // usage unreadable and therefore failing open) that the UI must surface.
  app.get('/api/budget', (req, res) => {
    const job = req.query.job ? getJob(db, req.query.job) : null;
    if (req.query.job && !job) return res.status(404).json({ error: 'not found' });
    res.json(policy.explain(job));
  });

  // A bead's job row is not plannable, and this is a safety rule rather than a
  // tidiness one. That row exists to carry per-bead cost history and ships
  // deliberately disabled with a spent `once` entry so the cron scheduler can
  // never arm it; `lib/projects.js` launches it directly, taking a lease,
  // re-reading the bead, claiming it, and closing it only on an asserted
  // completion. A planned `once` entry would fire it through the scheduler
  // instead — no lease, no claim, no marker check, no close — and could race the
  // poller for the same bead, which is the one thing the lease exists to prevent.
  // Checked here and not only in the dialog: the dialog is a convenience, this is
  // the rule.
  const beadJobIds = (ids) => ids.filter((id) => getJob(db, id)?.params?._beadId);
  // A merge-triage reviewer job (`_kind: 'triage'`) has the same problem: planned,
  // it would come back enabled with `_kind` stripped, an ordinary claude job.
  const isTriageJob = (job) => job?.params?._kind === 'triage';
  const triageJobIds = (ids) => ids.filter((id) => isTriageJob(getJob(db, id)));
  const NOT_PLANNABLE_TRIAGE = 'merge-triage reviewer jobs cannot be planned: LaunchBox starts those itself, in a read-only profile, and arming one here would run it as an ordinary job';
  const NOT_PLANNABLE = 'bead-backed jobs cannot be planned: the scheduler runs those from their project (lease, claim and close), and arming one here would bypass all three';

  // Burn-down preview. Never writes: the slots come back for the user to confirm.
  app.post('/api/budget/plan', (req, res) => {
    const b = req.body || {};
    const jobIds = Array.isArray(b.jobIds) ? b.jobIds : [b.jobIds].filter(Boolean);
    const beads = beadJobIds(jobIds);
    if (beads.length) return res.status(400).json({ ok: false, reason: NOT_PLANNABLE });
    if (triageJobIds(jobIds).length) return res.status(400).json({ ok: false, reason: NOT_PLANNABLE_TRIAGE });
    const result = policy.plan({
      window: b.window,
      targetPct: Number(b.targetPct),
      deadline: b.deadline || null,
      jobIds,
      minGapMin: Number(b.minGapMin) || undefined,
      maxConcurrent: Number(b.maxConcurrent) || undefined,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Confirmed plan → `once` entries on the named jobs. The slots are re-checked
  // here rather than trusted: a preview left open for an hour is stale, and
  // materialising fire times that have already passed would be silent no-ops.
  app.post('/api/budget/plan/apply', async (req, res) => {
    // A reviewer job is refused before the prompt, like a refusal the server decides alone.
    if (Array.isArray(req.body?.slots) && triageJobIds(req.body.slots.map((x) => x?.jobId)).length) {
      return res.status(400).json({ errors: [NOT_PLANNABLE_TRIAGE] });
    }
    // Gated because this route force-enables whatever it is given (see the
    // updateJob below) and arms future fire times. The spec gates "enable a
    // disabled job — the same, one click later"; this enables an arbitrary set of
    // them and schedules them, so leaving it open let a token holder override a
    // deliberate disable and install recurring fires with no dialog. It appeared
    // in neither of the spec's tables, which makes it an omission rather than a
    // decision — exactly what that table exists to prevent.
    if (!await approve(req, res, {
      action: 'budget.plan.apply',
      detail: 'schedule extra runs of existing jobs, enabling any that are currently turned off',
      grace: false,
    })) return;
    const slots = Array.isArray(req.body?.slots) ? req.body.slots : [];
    if (!slots.length) return res.status(400).json({ errors: ['slots required'] });
    if (slots.length > PLAN_SLOT_MAX) return res.status(400).json({ errors: [`at most ${PLAN_SLOT_MAX} slots`] });

    const byJob = new Map();
    for (const s of slots) {
      const at = new Date(s?.at ?? '');
      if (Number.isNaN(at.getTime())) return res.status(400).json({ errors: [`invalid slot time: ${s?.at}`] });
      if (at <= new Date()) return res.status(400).json({ errors: ['this plan has expired — re-plan and confirm again'] });
      const job = getJob(db, s?.jobId);
      if (!job) return res.status(404).json({ errors: [`unknown job: ${s?.jobId}`] });
      // Rejected wholesale rather than dropped: apply() below force-enables every
      // job it touches, so silently skipping this slot would leave the user's
      // confirmed plan short by one with nothing said.
      //
      // Measured consequence of not having this check (reproduced live 2026-07-25,
      // then fixed): the row came back enabled with a real future fire AND
      // `_beadId`/`_projectId` stripped, because the round-trip through
      // `validateJob` runs `validateFields`, which drops keys the extension does
      // not declare. That detaches the row from its bead permanently —
      // `findJobByBead` stops matching, so the poller can neither heal the row nor
      // reuse it, mints a second row for the same bead, and throws away the cost
      // history §4a.7 depends on. Meanwhile the orphan keeps firing the bead's
      // prompt on a schedule with no lease, no claim and no close.
      if (job.params?._beadId) return res.status(400).json({ errors: [NOT_PLANNABLE] });
      if (isTriageJob(job)) return res.status(400).json({ errors: [NOT_PLANNABLE_TRIAGE] });
      if (!byJob.has(job.id)) byJob.set(job.id, { job, ats: [] });
      byJob.get(job.id).ats.push(at.toISOString());
    }

    const enabled = [];
    const jobs = [];
    for (const { job, ats } of byJob.values()) {
      const schedules = [...scheduleEntries(job.schedule), ...ats.map((at) => ({ type: 'once', at }))];
      const v = validateJob({ ...job, schedules }, extensions, { windows: windows() });
      if (!v.ok) return res.status(400).json({ errors: v.errors });
      // A confirmed plan is an instruction to run: a disabled job would swallow
      // every slot silently, so enable it — and say so in the response.
      if (!job.enabled) enabled.push(job.name);
      const saved = updateJob(db, job.id, { ...v.job, enabled: true });
      scheduler.reload(saved.id);
      jobs.push(decorate(saved));
    }
    awake?.refresh();
    res.json({ ok: true, added: slots.length, jobs, enabled });
  });

  // ---------------------------------------------------------------- projects
  // Registered repos whose tasks live in their own `.beads/` (M4a). Two safety
  // gates run through these routes and both are load-bearing:
  //   1. `autoLabel` in the repo's own `.scheduler.json` — opt-in, never opt-out.
  //   2. human activation — nothing here may activate a project as a side effect.
  // An agent may write `.scheduler.json` and file beads; only a human may click
  // Activate. If one actor could do both, an agent could arrange for arbitrary
  // unattended work to run on this machine.

  const projectRoots = () => String(getSetting(db, 'projectRoots', '') || '')
    .split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  const bdPathSetting = () => getSetting(db, 'bdPath', 'bd') || 'bd';
  const worktreeRootSetting = () => getSetting(db, 'worktreeRoot', '') || worktreesDir();
  const beadsPollSec = () => Number(getSetting(db, 'beadsPollSec', BEADS_DEFAULT_POLL_SEC)) || BEADS_DEFAULT_POLL_SEC;

  // `~` is what a human types; every path we store is absolute so that
  // `getProjectByPath` can't be fooled into registering one repo twice.
  const expandPath = (p) => {
    const s = String(p ?? '').trim();
    if (!s) return '';
    return resolvePath(s.startsWith('~') ? join(homedir(), s.slice(1)) : s);
  };

  let bdInfo = { at: 0, version: null, error: null };
  async function bdStatus() {
    if (!beads) return { version: null, error: 'beads adapter not available', path: bdPathSetting() };
    if (bdInfo.at && Date.now() - bdInfo.at < BD_INFO_TTL_MS) return { ...bdInfo, at: undefined, path: bdPathSetting() };
    try {
      bdInfo = { at: Date.now(), version: await beads.version(), error: null };
    } catch (err) {
      bdInfo = { at: Date.now(), version: null, error: err?.message ?? String(err) };
    }
    return { version: bdInfo.version, error: bdInfo.error, path: bdPathSetting() };
  }

  // Everything the Projects tab needs about one project WITHOUT touching the
  // beads database: a list render must not cost one blocking `bd` call per row.
  // `reasons` is the "contributing nothing must never be silent" contract — a
  // project that will never do anything says why, in plain language.
  const decorateProject = (p) => {
    const parsed = parseProjectConfig(p.config ?? {});
    return {
      ...p,
      configErrors: parsed.errors,
      reasons: projects ? projects.explain(p, { config: parsed.config }) : [],
      warnings: projects?.warningsFor(p.id) ?? [],
      busyStreak: projects?.busyStreakFor(p.id) ?? 0,
      ready: projects?.readyFor(p.id) ?? { count: null, at: null },
      leases: { held: listLeases(db, { projectId: p.id, state: 'held' }).length },
    };
  };

  // 501 rather than 404: the routes exist, the engine behind them wasn't wired
  // in — a distinction worth keeping for anything embedding createApp directly.
  const needProjects = (res) => {
    if (projects && beads) return true;
    res.status(501).json({ error: 'project task sources are not available in this instance' });
    return false;
  };

  app.get('/api/projects', async (req, res) => {
    res.json({
      projects: listProjects(db).map(decorateProject),
      bd: await bdStatus(),
      roots: projectRoots(),
      worktreeRoot: worktreeRootSetting(),
      pollSec: projects?.pollSec() ?? beadsPollSec(),
      auditNote: AUDIT_NOTE,
    });
  });

  // Register one path by hand. Creates `pending` and NOTHING else — `state` is
  // deliberately not read from the body, so no payload can register-and-activate
  // in one call.
  app.post('/api/projects', async (req, res) => {
    if (!needProjects(res)) return;
    const path = expandPath(req.body?.path);
    if (!path) return res.status(400).json({ error: 'path required' });
    try {
      if (!statSync(path).isDirectory()) return res.status(400).json({ error: `${path} is not a directory` });
    } catch {
      return res.status(400).json({ error: `${path} does not exist` });
    }
    if (getProjectByPath(db, path)) return res.status(409).json({ error: 'that path is already registered' });
    let raw;
    try {
      raw = readFileSync(join(path, CONFIG_FILE), 'utf8');
    } catch {
      return res.status(400).json({
        error: `no ${CONFIG_FILE} at ${path} — a project declares itself with a committed ${CONFIG_FILE} `
          + 'naming the label a bead must carry to be eligible ({"autoLabel": "unattended"})',
      });
    }
    const parsed = parseProjectConfig(raw);
    const project = createProject(db, {
      name: parsed.config?.name || path.split('/').filter(Boolean).pop() || path,
      path,
      state: 'pending',
      config: parsed.config ?? rejectedConfig(parsed.errors),
    });
    // Learn where the database actually is now rather than at first poll, so the
    // tab can show the truth before anyone is asked to activate anything.
    let health = null;
    try { health = await projects.refreshHealth(project.id); } catch (err) { health = { ok: false, busy: false, reason: err?.message ?? String(err) }; }
    res.status(201).json({ project: decorateProject(getProject(db, project.id)), errors: parsed.errors, health });
  });

  // Scan `projectRoots` for `.scheduler.json`. Writes `pending` only; finding a
  // repo is not consent to run it.
  app.post('/api/projects/discover', async (req, res) => {
    if (!needProjects(res)) return;
    const roots = projectRoots();
    if (!roots.length) {
      return res.status(400).json({ error: 'no projectRoots configured — set them under Task sources in Settings' });
    }
    try {
      const found = await projects.discover();
      res.json({
        found: found.map((f) => ({ project: decorateProject(getProject(db, f.project.id)), created: f.created, errors: f.errors })),
        roots,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err) });
    }
  });

  // THE AIRLOCK. The only route that can make a project eligible to run work,
  // and it does exactly one thing so that it can never happen incidentally.
  app.put('/api/projects/:id', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const state = req.body?.state;
    if (!PROJECT_SETTABLE_STATES.includes(state)) {
      return res.status(400).json({
        error: `state must be one of ${PROJECT_SETTABLE_STATES.join('|')} — "pending" is written by discovery `
          + 'and "error" by the poller',
      });
    }
    // Activation is the airlock: it is what allows unattended agent runs with
    // write access in that repository. Never granted a grace window.
    //
    // Ordered AFTER validation deliberately: a malformed request must be refused
    // without making the user authenticate something that was never going to
    // happen. Same rule as POST /api/jobs.
    // Read before the approval so the prompt names the permission mode being
    // accepted; written only after it, so a denial leaves no partial state.
    const declared = state === 'active' ? await projects.readDeclaration(project.id) : null;
    const cfg = declared ?? project.config ?? {};
    const mode = cfg.defaults?.permMode ?? 'default';
    const autoLabel = cfg.autoLabel || 'none';
    const cwd = cfg.cwd ?? '.';
    const gates = cfg.gates ?? 'none';
    const agentId = agents.idOf(cfg);
    const agentNote = agentId === DEFAULT_AGENT ? '' : `; agent: ${agentId}`;
    const linked = (Array.isArray(cfg.linkFromMain) ? cfg.linkFromMain : []).join(', ') || 'none';
    if (state === 'active' && !await approve(req, res, {
      action: 'project.activate',
      detail: `activate the project “${project.name}” so it can run agents unattended in ${project.path} (permission mode: ${mode}; label: ${autoLabel}; cwd: ${cwd}; gates: ${gates}; linked from main: ${linked}${agentNote})`,
      grace: false,
    })) return;
    // Activation adopts the declaration as it is now, unpinned: this approval is
    // the human accepting it. Without it a widened permMode could never land.
    // Also copies the trusted hooks bead runs use (claude-scheduler-3xc.2); its
    // hash goes in the response so the owner can see what was approved.
    const adopted = state === 'active' ? projects.adoptDeclaration(project.id, declared) : null;
    // Probe before flipping the state so the response can say what activating
    // just signed up for, including a beads dir that doesn't resolve.
    let health = null;
    try { health = await projects.refreshHealth(project.id); } catch (err) { health = { ok: false, busy: false, reason: err?.message ?? String(err) }; }
    const updated = updateProject(db, project.id, { state });
    const parsed = parseProjectConfig(updated.config ?? {});
    res.json({
      project: decorateProject(updated),
      health,
      reasons: projects.explain(updated, { config: parsed.config, health }),
      warnings: projects.warningsFor(updated.id),
      ...(adopted ? { runHooks: { sha256: adopted.runHooks.sha256 } } : {}),
    });
  });

  // Un-register. A held lease means a bead of this project is running right now,
  // so the default is to refuse and name it rather than orphan a live run.
  app.delete('/api/projects/:id', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const held = listLeases(db, { projectId: project.id, state: 'held' });
    if (held.length && !req.body?.force) {
      return res.status(409).json({
        error: `${held.length} bead${held.length === 1 ? '' : 's'} of this project ${held.length === 1 ? 'is' : 'are'} still leased to a run`,
        held: held.map((l) => l.beadId),
      });
    }
    // Ordered here, BEFORE the bead-job deletion below, because a refusal must
    // leave zero partial state. The first placement of this gate sat after that
    // loop, which would have destroyed the jobs and their logs and then asked
    // permission — the precise write-before-gate bug the contract forbids.
    // Deletes the project AND every bead-backed job of it, with their logs --
    // the same data loss /api/cleanup is gated for, in one call.
    if (!await approve(req, res, {
      action: 'project.delete',
      detail: `stop tracking the project “${clampName(project.name)}” and delete its scheduled jobs and their run history`,
      grace: false,
    })) return;
    // A bead's job row is kept across runs to preserve its learned cost (§4a.7),
    // which means un-registering has to clear them deliberately — otherwise the
    // Jobs list keeps rows pointing at a project id that no longer resolves.
    const beadJobs = listJobsByProject(db, project.id);
    for (const job of beadJobs) {
      for (const p of deleteJob(db, job.id)) {
        try { unlinkSync(p); } catch {}
      }
      scheduler.reload(job.id);
    }
    deleteProject(db, project.id);
    awake?.refresh();
    res.json({ ok: true, removedJobs: beadJobs.length });
  });

  // Live `bd ready` passthrough for one project — human-initiated, so it is
  // allowed to be slow. Works on a `pending` project too: seeing what *would*
  // run is exactly what you want before deciding whether to activate.
  app.get('/api/projects/:id/ready', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const parsed = parseProjectConfig(project.config ?? {});
    const autoLabel = parsed.config?.autoLabel || null;
    const health = await beads.healthy(project);
    // Busy is not broken — and it short-circuits, because `ready` would then
    // block on the same lock and double the wait the browser is sitting through.
    if (health.busy) {
      return res.json({ beads: [], busy: true, reasons: [health.reason], health, autoLabel });
    }
    if (!health.ok) return res.json({ beads: [], busy: false, reasons: [health.reason], health, autoLabel });
    if (!parsed.ok) {
      return res.json({ beads: [], busy: false, reasons: parsed.errors, health, autoLabel });
    }
    try {
      const rows = await beads.ready(project, { label: autoLabel });
      res.json({ beads: rows, busy: false, reasons: [], health, autoLabel });
    } catch (err) {
      if (err?.busy) return res.json({ beads: [], busy: true, reasons: [err.message], health, autoLabel });
      res.status(502).json({ error: err?.message ?? String(err) });
    }
  });

  // Poll one project now. This can start runs — which is what an active project
  // means — but it changes no state, so it is not a back door around the airlock:
  // a `pending` project answers `skipped` with the reason.
  app.post('/api/projects/:id/poll', async (req, res) => {
    if (!needProjects(res)) return;
    if (!getProject(db, req.params.id)) return res.status(404).json({ error: 'not found' });
    try {
      const out = await projects.pollProject(req.params.id);
      res.json({ projectId: req.params.id, ...out, project: decorateProject(getProject(db, req.params.id)) });
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err) });
    }
  });

  // ------------------------------------------------------------------ sessions (M5 §5.6)
  // 501 rather than 404, same reason as needProjects: the routes exist, the
  // index behind them was not started for this instance.
  const needSessions = (res) => {
    if (sessions) return true;
    res.status(501).json({ error: 'the sessions index is not available in this instance' });
    return false;
  };

  // Resolve a cached row's filePath against the index root, exactly like
  // extensions/claude/sessions.js's own (unexported) fileFor. get() does not apply that guard
  // — only conversation()/rename()/remove() do — so the image route, which
  // reads the file directly rather than through those, has to repeat it: the id
  // regex alone would not survive someone storing a crafted row (docs/plans/
  // 2026-07-25-m5-sessions-dashboard.md:151, "keep the upstream path-traversal
  // guards").
  function resolvedSessionFile(idx, row) {
    if (!row?.filePath) return null;
    const resolved = resolvePath(row.filePath);
    const base = resolvePath(idx.root());
    return resolved === base || resolved.startsWith(base + '/') ? resolved : null;
  }

  app.get('/api/sessions', (req, res) => {
    if (!needSessions(res)) return;
    // `root` is additive (claude-scheduler-nc5). The index root is the single
    // most useful fact when the list comes back empty — Claude Code running
    // under a different HOME, or CS_SESSIONS_ROOT pointing elsewhere, is the
    // likeliest cause — and until now it was never sent, so the /v2 empty state
    // could only say "the Claude Code transcript directory". Resolved here the
    // same way resolvedSessionFile() resolves it, so what the UI prints is the
    // path the guards actually compare against, not a relative spelling of it.
    res.json({
      ...sessions.list({ all: req.query.all === '1' || req.query.all === 'true' }),
      root: resolvePath(sessions.root()),
    });
  });

  // The separate sessions dashboard, for a frame (lib/dashboard.js). POST: the first one starts it.
  app.post('/api/sessions-dashboard', async (req, res) => {
    if (!dashboard) return res.status(503).json({ error: 'the sessions dashboard is not available' });
    try { res.json(await dashboard.open()); } catch (err) { res.status(err.status ?? 500).json({ error: err.message, code: err.code }); }
  });

  // Who uses the Mac (lib/mac-load.js). It starts and stops nothing: a note is shown, and `ask`
  // sends one fixed message, so the token is enough.
  const macRoute = (work) => async (req, res) => {
    if (!mac) return res.status(503).json({ error: 'the Mac is not measured here' });
    try { res.json(await work(req.body ?? {})); } catch (err) { res.status(err.status ?? 500).json({ error: err.message }); }
  };
  app.get('/api/v2/mac', macRoute(() => mac.snapshot()));
  app.post('/api/v2/mac/who', macRoute((body) => mac.who(body))); // mcp/tools/whoami.mjs

  // Beads for agents (lib/agent-beads.js, mcp/tools/bead-*.mjs). The token is enough, as for the
  // notes: a claim starts nothing, and what it takes out of the queue only its holder puts back. A
  // filed bead has no label, so it starts nothing either.
  const agentBeads = beads && mac ? createAgentBeads({ db, beads, mac }) : null;
  for (const what of ['ready', 'claim', 'release', 'file']) app.post(`/api/v2/agent-beads/${what}`, macRoute((body) => {
    if (!agentBeads) throw Object.assign(new Error('the task lists are not available here'), { status: 503 });
    return agentBeads[what](body);
  }));

  // Messages between agents (lib/agent-messages.js). The GET is for the owner's page.
  const messageRoute = (work) => macRoute((body) => {
    if (!messages) throw Object.assign(new Error('there are no messages here'), { status: 503 });
    return work(body);
  });
  app.get('/api/v2/agent-messages', messageRoute(() => messages.all()));
  for (const what of ['agents', 'send', 'read']) app.post(`/api/v2/agent-messages/${what}`, messageRoute((body) => messages[what](body)));

  // What runs, and how a bead's last run ended, for agents (lib/agent-runs.js, mcp/tools/runs-now.mjs and
  // run-result.mjs). Both only read; of a run's log only the closing message leaves, at most 1500 characters.
  const agentRuns = createAgentRuns({ db, branches });
  const runsRoute = (work) => async (req, res) => {
    try { res.json(await work(req.body ?? {})); } catch (err) { res.status(err.status ?? 500).json({ error: err.message }); }
  };
  app.get('/api/v2/agent-runs/now', runsRoute(() => agentRuns.now()));
  app.post('/api/v2/agent-runs/result', runsRoute((body) => agentRuns.result(body)));

  app.put('/api/v2/mac/note', macRoute((body) => mac.addNote(body)));
  app.delete('/api/v2/mac/note', macRoute((body) => mac.endNote(body)));
  app.post('/api/v2/mac/ask', macRoute((body) => mac.ask(body)));

  app.get('/api/sessions/:id', (req, res) => {
    if (!needSessions(res)) return;
    const session = sessions.get(req.params.id);
    if (!session) return res.status(404).json({ error: 'not found' });
    res.json({ session });
  });

  app.get('/api/sessions/:id/conversation', async (req, res) => {
    if (!needSessions(res)) return;
    // sessions.conversation() applies both traversal guards itself (id regex,
    // then the realpath-under-root check on the resolved file) and returns
    // null on either failure — same shape as "not found" so a probe cannot
    // distinguish "no such session" from "that file escaped the root".
    const convo = await sessions.conversation(req.params.id);
    if (!convo) return res.status(404).json({ error: 'not found' });
    res.json(convo);
  });

  app.post('/api/sessions/:id/rename', async (req, res) => {
    if (!needSessions(res)) return;
    const result = await sessions.rename(req.params.id, req.body?.name);
    if (!result.ok) return res.status(result.status ?? 400).json({ error: result.error });
    res.json({ session: result.session });
  });

  app.delete('/api/sessions/:id', async (req, res) => {
    if (!needSessions(res)) return;
    // claude-scheduler-3xc.11. Irreversible, so Touch ID with no grace. Looked
    // up first so an unknown or running session is refused before anyone is
    // asked; remove() re-checks liveness against the file's mtime.
    const row = sessions.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    if (row.running) {
      return res.status(409).json({ error: 'that session is running — stop it before deleting the transcript' });
    }
    const title = String(row.customTitle || row.aiTitle || row.firstPrompt || row.id).slice(0, 80);
    if (!await approve(req, res, {
      action: 'session.delete',
      detail: `delete the Claude session transcript “${title}”`,
      grace: false,
    })) return;
    const result = await sessions.remove(req.params.id);
    if (!result.ok) return res.status(result.status ?? 400).json({ error: result.error });
    res.json({ ok: true, id: result.id });
  });

  // osascript -> Terminal, reusing the claude extension's own "Resume in
  // Terminal" run action rather than re-deriving its shell-escaping: one place
  // knows how to build that command line, whether it is reached from a run or
  // from the sessions index.
  app.post('/api/sessions/:id/resume', async (req, res) => {
    if (!needSessions(res)) return;
    const spec = sessions.resumeSpec(req.params.id);
    if (!spec) return res.status(404).json({ error: 'not found' });
    // A guessed cwd does not exist on disk (extensions/claude/sessions.js's own cwdGuessed
    // comment): `cd`-ing into it before --resume would fail confusingly rather
    // than usefully, so this is refused with the reason instead of attempted.
    if (spec.cwdGuessed) {
      return res.status(400).json({
        error: `the working directory for this session could not be recovered (decoded to "${spec.cwd}", which does not exist) — resuming here would land nowhere`,
      });
    }
    const action = extensions.get(DEFAULT_AGENT)?.runActions?.find((a) => a.id === 'resume');
    if (!action) return res.status(501).json({ error: 'the claude extension is not loaded' });
    try {
      const result = await action.exec({
        run: { meta: { sessionId: spec.id } },
        job: { cwd: spec.cwd },
        setting: (k, d) => getSetting(db, k, d),
        execFileFn,
      });
      res.json({ ...(result ?? { ok: true }), cwd: spec.cwd });
    } catch (err) {
      res.status(500).json({ error: String(err?.message ?? err) });
    }
  });

  // Pasted images in transcripts (claude-scheduler-56m). Addressed the way
  // readConversation() names them — row uuid + index — and decoded on demand
  // from the session file: never externalised to a sidecar dir (M5 §5.6).
  // Served only as one of four image types, whatever the file claims: a row
  // whose media_type says text/html must not turn this route into a page.
  const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
  app.get('/api/sessions/:id/image/:uuid/:i', async (req, res) => {
    if (!needSessions(res)) return;
    const { uuid } = req.params;
    const i = Number(req.params.i);
    if (!sessionFiles.ROW_UUID_RE.test(uuid) || !Number.isInteger(i) || i < 0) {
      return res.status(400).json({ error: 'uuid must be a row uuid and i a non-negative integer' });
    }
    const row = sessions.get(req.params.id);
    if (!row) return res.status(404).json({ error: 'not found' });
    const file = resolvedSessionFile(sessions, row);
    if (!file) return res.status(404).json({ error: 'not found' });
    const image = await sessionFiles.readImage(file, uuid, i);
    if (!image?.data) return res.status(404).json({ error: 'not found' });
    if (!IMAGE_TYPES.has(image.mediaType)) return res.status(415).json({ error: 'not an image type this route serves' });
    let buf;
    try { buf = Buffer.from(image.data, 'base64'); } catch { return res.status(500).json({ error: 'could not decode image data' }); }
    res.set('Content-Type', image.mediaType);
    res.set('X-Content-Type-Options', 'nosniff');
    // Private: an auth-gated read of the owner's transcript, never shared-cacheable.
    res.set('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  });

  // ------------------------------------------------------------------ bursts
  // "Spend ~15% of this window working through ready beads." The burst owns *when*
  // to attempt and *whether the budget still allows it*; the attempt itself goes
  // through projects.pollProject, which holds the lease, re-reads the bead, claims
  // it and owns the outcome. These routes must never launch anything themselves.
  const needBurst = (res) => {
    if (!burst) { res.status(503).json({ error: 'bursts are not available in this process' }); return false; }
    return true;
  };

  // Preview. Writes nothing — the slots come back for the user to confirm, and the
  // 400 carries `reason` so the existing client error handling renders it.
  app.post('/api/bursts/plan', (req, res) => {
    if (!needBurst(res)) return;
    const b = req.body || {};
    const result = burst.plan({
      window: b.window,
      budgetPct: Number(b.budgetPct),
      projectIds: Array.isArray(b.projectIds) ? b.projectIds : [b.projectIds].filter(Boolean),
      maxRuns: b.maxRuns == null || b.maxRuns === '' ? null : Number(b.maxRuns),
      minGapMin: b.minGapMin == null || b.minGapMin === '' ? null : Number(b.minGapMin),
      deadline: b.deadline || null,
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  // Confirm. Re-validated rather than trusted: a preview left open goes stale, and
  // an expired timetable is rejected WHOLESALE rather than part-applied, matching
  // /api/budget/plan/apply. Nothing here is claimed — the first bead is claimed at
  // the first attempt, not now.
  app.post('/api/bursts', (req, res) => {
    if (!needBurst(res)) return;
    const b = req.body || {};
    const slots = Array.isArray(b.slots) ? b.slots : [];
    if (!slots.length) return res.status(400).json({ errors: ['slots required'] });
    if (slots.length > PLAN_SLOT_MAX) return res.status(400).json({ errors: [`at most ${PLAN_SLOT_MAX} slots`] });
    const projectIds = Array.isArray(b.projectIds) ? b.projectIds.filter(Boolean) : [];
    if (!projectIds.length) return res.status(400).json({ errors: ['projectIds required'] });

    const ats = [];
    for (const s of slots) {
      const at = new Date(typeof s === 'string' ? s : s?.at ?? '');
      if (Number.isNaN(at.getTime())) return res.status(400).json({ errors: [`invalid slot time: ${JSON.stringify(s)}`] });
      ats.push(at.toISOString());
    }
    // The last slot may legitimately be far out; it is the FIRST one passing that
    // means the preview went stale on screen.
    if (new Date(ats[0]).getTime() <= Date.now()) {
      return res.status(400).json({ errors: ['this plan has expired — re-plan and confirm again'] });
    }
    // The airlock is re-checked here, not just at plan time: a project could have
    // been paused or de-activated between preview and confirm.
    for (const id of projectIds) {
      const p = getProject(db, id);
      if (!p) return res.status(404).json({ errors: [`unknown project: ${id}`] });
      if (p.state !== 'active') return res.status(400).json({ errors: [`${p.name} is ${p.state} — only an activated project can contribute to a burst`] });
    }

    const r = burst.start({
      window: b.window, budgetPct: Number(b.budgetPct), projectIds, slots: ats,
      maxRuns: b.maxRuns == null || b.maxRuns === '' ? null : Number(b.maxRuns),
      minGapMin: b.minGapMin == null || b.minGapMin === '' ? null : Number(b.minGapMin),
    });
    if (!r.ok) return res.status(409).json({ errors: [r.reason] });
    res.status(201).json({ ok: true, burst: r.burst });
  });

  app.get('/api/bursts', (req, res) => {
    if (!needBurst(res)) return;
    res.json({ active: burst.status(), bursts: burst.history({ limit: Number(req.query.limit) || 20 }) });
  });

  app.post('/api/bursts/:id/cancel', (req, res) => {
    if (!needBurst(res)) return;
    const active = burst.status();
    if (!active || active.id !== req.params.id) return res.status(404).json({ error: 'no such running burst' });
    const r = burst.cancel('cancelled from the UI');
    if (!r.ok) return res.status(409).json({ error: r.reason });
    res.json(r);
  });

  // ------------------------------------------------------------- v2: overview
  // GET /api/v2/overview (claude-scheduler-btv.2, C1a) — one additive
  // aggregation endpoint for the /v2 Overview tab (C1, btv.8, blocked on this).
  // Additive only: nothing existing reads this, and nothing here re-derives
  // logic that already lives in lib/ — it calls the same collaborators the
  // rest of this file calls and reshapes their answers.
  //
  // Every section carries ITS OWN `asOf`, per REVIEW.md #8: usage/budget use
  // the usage poll's own `checkedAt`, project pulse uses the latest project's
  // own `lastPollAt`, and attention/next-24h/running/today are read live from
  // the db at request time, so `now` is an honest as-of for those — never one
  // global timestamp standing in for all of them.
  //
  // Why a fire was refused stays owned by lib/budget.js and lib/pause.js —
  // nothing here re-derives the *decision*. Two ways in, and which one applies
  // depends entirely on whether the reason is live or remembered:
  //
  //   LIVE — `policy.explain(job).blockedReason` (claude-scheduler-ddu) already
  //   IS `{code, ...values}`. `liveBudgetReason()` below just reads it. No
  //   regex, so rewording budget.js's prose cannot degrade a /v2 reason to
  //   `{code:'other'}` — which is exactly what used to happen.
  //
  //   HISTORICAL — `meta.skipReason` on a stored run row is prose, frozen at
  //   the moment of the skip, with no structured twin anywhere. Rows written
  //   before ddu (and pause.gate's `paused (<mode>)`, still prose-only) can
  //   only be read by parsing that sentence, so `SKIP_REASON_PATTERNS` and
  //   `decodeReason` STAY. They are the decoder for old rows, not the live
  //   path — do not "simplify" them away.
  const SKIP_REASON_PATTERNS = [
    // "paused: fable at 90% (critical)" — blockReason's severity-bucket branch.
    { code: 'bucket_severity', re: /^paused: (.+?) at (-?[\d.]+)% \((\w+)\)$/,
      map: (m) => ({ bucket: m[1], percent: Number(m[2]), severity: m[3] }) },
    // "reserving 5h headroom (82% used)" — blockReason's reserve-window branch.
    { code: 'reserve', re: /^reserving (.+?) headroom \((-?[\d.]+)% used\)$/,
      map: (m) => ({ windowLabel: m[1], usedPct: Number(m[2]) }) },
    // "job needs 40% headroom (12% left)" — blockReason's per-job floor branch.
    { code: 'job_min_headroom', re: /^job needs (-?[\d.]+)% headroom \((-?[\d.]+)% left\)$/,
      map: (m) => ({ minHeadroomPct: Number(m[1]), leftPct: Number(m[2]) }) },
    // "paused (hold)" — pause.gate's only sentence shape.
    { code: 'paused', re: /^paused \((\w+)\)$/, map: (m) => ({ mode: m[1] }) },
  ];
  function decodeReason(raw) {
    if (!raw) return null;
    for (const { code, re, map } of SKIP_REASON_PATTERNS) {
      const m = re.exec(raw);
      if (m) return { code, ...map(m), message: raw };
    }
    return { code: 'other', message: raw }; // a future lib/ sentence shape — still surfaced, just undecoded
  }

  // The live budget reason for a fire, from the guard's own structured answer.
  // Takes the whole `explain()` result rather than a field so a caller cannot
  // accidentally hand it the sentence: if `blockedReason` were ever missing
  // while `blocked` is set, this returns `{code:'unstructured'}` — visibly
  // wrong — instead of quietly regex-guessing and looking fine.
  function liveBudgetReason(explained) {
    if (!explained?.blocked) return null;
    const r = explained.blockedReason;
    return r ? { ...r } : { code: 'unstructured', message: explained.blocked };
  }

  // A run finished more than this long ago is not "needs attention" anymore —
  // it's history, which the Runs tab already covers.
  const NEEDS_ATTENTION_LOOKBACK_MS = 48 * 3600_000;
  const TODAY_STATUSES = ['ok', 'fail', 'timeout', 'skipped', 'killed', 'stopped'];

  app.get('/api/v2/overview', async (req, res) => {
    const nowIso = new Date().toISOString();
    const nowMs = Date.now();

    // ---- headroom ---------------------------------------------------------
    const snap = usage?.snapshot() ?? null;
    const settingsOut = policy.settings();
    const overallExplain = policy.explain();
    const warnPct = usageWarnPct();
    const critPct = usageCritPct();
    const namedWindows = [
      { key: 'five_hour', label: '5-hour window', reservePct: settingsOut.reserveFiveHourPct },
      { key: 'seven_day', label: 'Week', reservePct: settingsOut.reserveWeeklyPct },
    ].map(({ key, label, reservePct }) => {
      const w = snap?.windows?.[key] ?? null;
      const percent = typeof w?.percent === 'number' ? w.percent : null;
      return {
        key, label, reservePct, warnPct, critPct,
        percent, resetsAt: w?.resetsAt ?? null,
        // Never 0 for "not known" — a real 0% is a legitimate percent, so absence
        // is its own flag rather than a value that would render as a healthy meter.
        unknown: percent === null,
      };
    });
    const modelWindows = (snap?.buckets ?? []).map((b) => ({
      kind: b.kind, group: b.group, scopeModel: b.scopeModel,
      percent: typeof b.percent === 'number' ? b.percent : null,
      severity: b.severity, resetsAt: b.resetsAt, isActive: b.isActive,
      unknown: typeof b.percent !== 'number',
    }));
    const headroom = {
      // The usage poll's own timestamp, never Date.now() — a stale reading must
      // read as stale, not as "checked just now".
      asOf: snap?.checkedAt ?? null,
      available: snap?.available === true,
      stale: snap?.stale ?? null,
      guard: {
        enforcing: overallExplain.enforcing,
        why: overallExplain.why, // e.g. "guard is off" or the fail-open reason — never silently omitted
        reserveFiveHourPct: settingsOut.reserveFiveHourPct,
        reserveWeeklyPct: settingsOut.reserveWeeklyPct,
        pauseOnWarning: settingsOut.pauseOnWarning,
      },
      windows: namedWindows,
      modelWindows,
      // Settings → "Overview headroom" (bead 5v2.1): banner = meters; compact
      // and a legacy off = numbers only. Passed through raw, not re-mapped.
      display: usageShow(),
    };

    const jobs = listJobs(db);
    const jobById = new Map(jobs.map((j) => [j.id, j]));

    // ---- needs attention ----------------------------------------------------
    // Every item's reason is inline, structured data (REVIEW.md's single best
    // property of the design) — never a pre-composed sentence.
    const attention = [];
    for (const job of jobs) {
      const recent = listRuns(db, { jobId: job.id, limit: 10 })
        .filter((r) => !['running', 'queued'].includes(r.status));
      const last = recent[0];
      if (!last?.finishedAt) continue;
      if (nowMs - new Date(last.finishedAt).getTime() > NEEDS_ATTENTION_LOOKBACK_MS) continue;
      if (last.status === 'timeout') {
        let streak = 0;
        for (const r of recent) { if (r.status === 'timeout') streak++; else break; }
        attention.push({
          id: last.id, jobId: job.id, jobName: job.name, kind: 'timeout',
          occurredAt: last.finishedAt,
          reason: { code: 'timeout', timeoutMin: job.timeoutMin, streak, retryCount: job.retryCount },
        });
      } else if (last.status === 'skipped' && last.meta?.skipReason) {
        attention.push({
          id: last.id, jobId: job.id, jobName: job.name, kind: 'skipped',
          occurredAt: last.finishedAt,
          reason: decodeReason(last.meta.skipReason),
        });
      } else if (last.status === 'killed') {
        attention.push({
          id: last.id, jobId: job.id, jobName: job.name, kind: 'killed',
          occurredAt: last.finishedAt,
          reason: { code: 'killed' },
        });
      } else if (last.status === 'stopped') {
        attention.push({
          id: last.id, jobId: job.id, jobName: job.name, kind: 'stopped',
          occurredAt: last.finishedAt,
          reason: { code: 'stopped', stopReason: last.meta?.stopReason ?? null, stopRung: last.meta?.stopRung ?? null },
        });
      }
    }
    // Project issues — bd-busy streaks, warnings, or the poller's own `error`
    // state. Read entirely off in-memory/db state (busyStreakFor/warningsFor are
    // maps, not `bd` calls), so this costs zero extra `bd` invocations.
    if (projects && beads) {
      for (const p of listProjects(db)) {
        const busyStreak = projects.busyStreakFor(p.id);
        const warnings = projects.warningsFor(p.id);
        if (p.state === 'error' || busyStreak > 0 || warnings.length) {
          attention.push({
            id: `project:${p.id}`, jobId: null, jobName: p.name, kind: 'project_issue',
            occurredAt: p.lastPollAt ?? null,
            reason: {
              code: p.state === 'error' ? 'project_error' : busyStreak > 0 ? 'bd_busy' : 'project_warning',
              busyStreak, warnings, lastError: p.lastError ?? null,
            },
          });
        }
      }
    }

    // ---- next 24 hours ------------------------------------------------------
    const next24h = next24hOf({
      jobs, windows: windows(), pauseMode: pause?.mode() ?? 'off', nowIso, nowMs,
      budgetFor: (job) => {
        const budgetExplain = policy.explain(job);
        return { blocked: !!budgetExplain.blocked, budget: liveBudgetReason(budgetExplain) };
      },
    });

    // ---- running now --------------------------------------------------------
    const runningRows = listRuns(db, { status: 'running', limit: 50 });
    const running = {
      asOf: nowIso,
      runs: runningRows.map((r) => {
        const job = jobById.get(r.jobId) ?? getJob(db, r.jobId);
        return {
          runId: r.id, jobId: r.jobId, jobName: job?.name ?? '(deleted job)',
          type: job?.type ?? null, trigger: r.trigger,
          startedAt: r.startedAt,
          elapsedMs: r.startedAt ? nowMs - new Date(r.startedAt).getTime() : null,
          sessionId: r.meta?.sessionId ?? null,
        };
      }),
    };

    // ---- today so far ---------------------------------------------------
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const startOfDayIso = startOfDay.toISOString();
    const todayRuns = listRuns(db, { limit: 2000 })
      .filter((r) => TODAY_STATUSES.includes(r.status) && r.createdAt >= startOfDayIso);
    const today = {
      asOf: nowIso,
      total: todayRuns.length,
      byStatus: Object.fromEntries(TODAY_STATUSES.map((s) => [s, todayRuns.filter((r) => r.status === s).length])),
    };

    // ---- automation / project pulse -----------------------------------
    let automation;
    if (projects && beads) {
      const rows = listProjects(db).map(decorateProject);
      const lastPolls = rows.map((p) => p.lastPollAt).filter(Boolean).sort();
      automation = {
        available: true,
        // The latest project's own lastPollAt — not Date.now(): projects are
        // polled independently of this request.
        asOf: lastPolls.length ? lastPolls[lastPolls.length - 1] : null,
        pollSec: projects.pollSec(),
        bd: await bdStatus(),
        projects: rows.map((p) => ({
          id: p.id, name: p.name, state: p.state,
          ready: p.ready, busyStreak: p.busyStreak, warnings: p.warnings, reasons: p.reasons,
          lastPollAt: p.lastPollAt, lastError: p.lastError,
        })),
        burst: burst ? { active: burst.status(), recent: burst.history({ limit: 3 }) } : null,
      };
    } else {
      // Not zero, not an empty projects list standing in for "none registered" —
      // explicitly unavailable, so the UI can render "not known" rather than a
      // healthy-looking empty state.
      automation = { available: false, asOf: null, pollSec: null, bd: null, projects: null, burst: null };
    }

    // ---- spend (btv.25) -----------------------------------------------------
    // LaunchBox's own use, in % of the weekly window, from per-run deltas. Read
    // live at request time, so the (injectable) clock is its honest as-of.
    const spendNowMs = clock();
    const spendNowIso = new Date(spendNowMs).toISOString();
    const prevVisitAt = getSetting(db, 'prevVisitAt');
    const last7 = spendRollup(db, { sinceIso: new Date(spendNowMs - 7 * 24 * 3600_000).toISOString(), untilIso: spendNowIso });
    const spend = {
      asOf: spendNowIso,
      // null before any second visit — not 0, which would read as "nothing spent".
      sinceVisit: {
        pct: prevVisitAt ? spendRollup(db, { sinceIso: prevVisitAt, untilIso: spendNowIso }).pct : null,
        from: prevVisitAt,
      },
      last7,
    };

    res.json({
      generatedAt: nowIso,
      pause: pause ? pause.status() : null,
      headroom,
      attention: { asOf: nowIso, items: attention },
      next24h,
      running,
      today,
      automation,
      spend,
    });
  });

  // POST /api/v2/visits (btv.25) — the /v2 page announces a visit; the rule is
  // nextVisit() above. Behind the same /api token gate as every other route.
  app.post('/api/v2/visits', (req, res) => {
    const next = nextVisit({
      lastVisitAt: getSetting(db, 'lastVisitAt'),
      prevVisitAt: getSetting(db, 'prevVisitAt'),
    }, clock());
    setSetting(db, 'lastVisitAt', next.lastVisitAt);
    if (next.prevVisitAt) setSetting(db, 'prevVisitAt', next.prevVisitAt);
    res.json(next);
  });

  // ------------------------------------------------------ v2: project graph
  // GET /api/v2/projects/:id/graph.html (claude-scheduler-vo4.4, Phase A of the
  // beads visualizer). Additive and read-only: bd renders the graph, and this
  // endpoint's only job is to make bd's page safe to serve from a daemon that
  // also holds an API token. Two things do that:
  //   1. localiseGraphHtml() rewrites bd's https://d3js.org script reference to
  //      the vendored copy, and REFUSES (not passes through) any other origin.
  //   2. GRAPH_CSP contains the page's own inline script — see its comment for
  //      why 'unsafe-inline' is survivable only next to `connect-src 'none'`.
  // The path bd is invoked in comes from the stored project row, never from the
  // request: the id selects a row, it does not name a directory.
  //   3. The frame reaches this endpoint with a one-time ticket rather than a
  //      header, because a document navigation has no headers to carry — see
  //      createGraphTickets() and POST .../graph-ticket below.
  app.get('/api/v2/projects/:id/graph.html', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    try {
      const raw = await beads.graphHtml(project);
      const { html } = localiseGraphHtml(raw);
      res.set('Content-Security-Policy', GRAPH_CSP);
      // The URL carries a (spent) ticket, so it must not travel: the vendored
      // D3 request the frame makes next would otherwise send it as a Referer.
      res.set('Referrer-Policy', 'no-referrer');
      // The page is served from the daemon's own origin; a sniffed content type
      // is one more way inline script could be reinterpreted.
      res.set('X-Content-Type-Options', 'nosniff');
      res.type('html').send(html);
    } catch (err) {
      // Busy is not broken — same rule as GET /api/projects/:id/ready: a human
      // running bd in the same repo must not look like a failure.
      if (err?.busy) return res.status(503).json({ error: err.message, busy: true });
      // 502: bd or its output is what failed, not this request.
      res.status(502).json({ error: err?.message ?? String(err) });
    }
  });

  // POST /api/v2/projects/:id/graph-ticket (claude-scheduler-vo4.8). Behind the
  // Bearer header like every other /api route — this is the authenticated XHR
  // that buys the unauthenticated document navigation above its one entry.
  // POST, not GET, because it creates state; the CSRF guard therefore applies
  // to it too, and a cross-origin page cannot mint one.
  app.post('/api/v2/projects/:id/graph-ticket', (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    // Bound to the row's id, not to the string in the request: the ticket can
    // only ever open the project it was minted for.
    const { ticket, ttlMs } = graphTickets.mint(project.id);
    res.json({ ticket, ttlMs });
  });

  // ------------------------------------------------------- v2: review queue
  // The three routes behind #review (Task 8 of
  // .superpowers/sdd/2026-09-24-scheduler-skills). A scheduled run leaves its
  // work on a `scheduler/<repo>--<beadId>` branch and never touches main — so
  // main only ever moves when a human says so, here, behind Touch ID.
  //
  // THE CONTAINMENT. `:name` is the branch WITHOUT its `scheduler/` prefix, and
  // branchName() below is the ONLY place the prefix is added. A request
  // therefore cannot name `main`, `feature/whatever`, or anything reached by
  // traversal: a name carrying a slash or a dot-dot resolves to nothing at all
  // and is refused before the repository is touched. Asserted from the request
  // side in tests/review-api.test.js, and by the state of the repo afterwards.
  const needBranches = (res) => {
    if (branches) return true;
    res.status(501).json({ error: 'branch review is not available in this instance' });
    return false;
  };

  const branchName = (req) => {
    const name = String(req.params.name ?? '');
    // Prefix added here and only here.
    if (!name || name.includes('/') || name.includes('..')) return null;
    return `scheduler/${name}`;
  };

  // ---- Merge triage: the switch, the rules settings and the vote history
  // (phase 1: off or shadow). Order in every route: validate the body, then the
  // refusals the server can decide alone, then approve() (grace: false), then
  // the write. Globs, reasons and titles are untrusted strings: JSON only.
  const triageBody = (project) => {
    const s = getTriageSettings(db, project.id);
    return {
      projectId: project.id, mode: s.mode, onSince: s.onSince,
      shadowResults: shadowResults(db, project.id), shadowNeeded: SHADOW_NEEDED, liveAllowed: false,
      alwaysReview: s.alwaysReview, maxFiles: s.maxFiles, maxLines: s.maxLines, model: s.model,
      defaults: { maxFiles: DEFAULT_CAPS.maxFiles, maxLines: DEFAULT_CAPS.maxLines },
    };
  };
  // Turning triage on or changing its rules needs a real approver that is not
  // degraded. `approve()` returns true when none is wired, so refuse here.
  const triageApprovalRefusal = (res) => {
    if (!approval) { res.status(503).json({ error: APPROVAL_ERROR.approval_unavailable, code: 'approval_unavailable' }); return true; }
    if (approval.available?.().degraded) {
      res.status(409).json({ error: 'approval is degraded (no Touch ID), so merge triage cannot be turned on or changed', code: 'approval-degraded' });
      return true;
    }
    return false;
  };
  // How many tracked files (the default branch's tree) each saved pattern matches, so a typo that
  // matches nothing shows. Null when the repository cannot be read: the save does not depend on it.
  const alwaysReviewMatches = async (project) => {
    if (!branches?.filesAt) return null;
    try {
      const files = [...await branches.filesAt(project.path)];
      return getTriageSettings(db, project.id).alwaysReview.map((pattern) => ({ pattern, count: files.filter((f) => matchesAlways(f, pattern)).length }));
    } catch { return null; }
  };
  const TRIAGE_MODELS = ['default', 'opus', 'sonnet', 'haiku'];
  const intIn = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

  app.get('/api/v2/projects/:id/triage', (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    res.json(triageBody(project));
  });

  app.put('/api/v2/projects/:id/triage', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const mode = req.body?.mode;
    if (!['off', 'shadow', 'live'].includes(mode)) return res.status(400).json({ error: '`mode` must be off or shadow' });
    if (mode === 'live') {
      return res.status(409).json({ code: 'live-not-built', error: 'Automatic merging is not built yet. Triage can be off or shadow.' });
    }
    if (mode === getTriageSettings(db, project.id).mode) return res.json(triageBody(project));
    if (mode === 'shadow') {
      if (triageApprovalRefusal(res)) return;
      if (!await approve(req, res, {
        action: 'triage.on',
        detail: `turn on merge triage (shadow: votes only) for “${project.name}”`,
        grace: false,
      })) return;
    }
    setTriageMode(db, project.id, mode);
    res.json(triageBody(project));
  });

  app.put('/api/v2/projects/:id/triage/settings', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const patch = {};
    if ('alwaysReview' in b) {
      const g = b.alwaysReview;
      if (!Array.isArray(g) || g.length > 50 || !g.every((x) => typeof x === 'string' && x.length >= 1 && x.length <= 200 && !/[\0\r\n]/.test(x))) {
        return res.status(400).json({ error: '`alwaysReview` must be at most 50 globs of 1 to 200 characters, with no NUL or line break' });
      }
      if (g.some((x) => x.startsWith('/') || /[\\\][{}!()]/.test(x))) {
        return res.status(400).json({ error: 'always-review patterns support only *, ** and ?' });
      }
      patch.alwaysReview = g;
    }
    if ('maxFiles' in b) {
      if (b.maxFiles !== null && !intIn(b.maxFiles, 1, 200)) return res.status(400).json({ error: '`maxFiles` must be an integer from 1 to 200' });
      patch.maxFiles = b.maxFiles;
    }
    if ('maxLines' in b) {
      if (b.maxLines !== null && !intIn(b.maxLines, 1, 10000)) return res.status(400).json({ error: '`maxLines` must be an integer from 1 to 10000' });
      patch.maxLines = b.maxLines;
    }
    if ('model' in b) {
      if (b.model !== null && !TRIAGE_MODELS.includes(b.model)) return res.status(400).json({ error: '`model` must be default, opus, sonnet, haiku or null' });
      patch.model = b.model;
    }
    const cur = getTriageSettings(db, project.id);
    const changed = Object.keys(patch).some((k) => JSON.stringify(patch[k]) !== JSON.stringify(cur[k]));
    if (!changed) return res.json({ ...triageBody(project), alwaysReviewMatches: await alwaysReviewMatches(project) });
    if (triageApprovalRefusal(res)) return;
    if (!await approve(req, res, {
      action: 'triage.settings',
      detail: `change the merge triage rules for “${project.name}”`,
      grace: false,
    })) return;
    setTriageSettings(db, project.id, patch);
    res.json({ ...triageBody(project), alwaysReviewMatches: await alwaysReviewMatches(project) });
  });

  app.get('/api/v2/projects/:id/triage/history', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const n = Number.parseInt(String(req.query.limit ?? ''), 10);
    const limit = Number.isFinite(n) ? Math.min(100, Math.max(1, n)) : 20;
    const titleOf = beadTitles(db, new Map([[project.id, project.name]]));
    const rows = [];
    const triageRows = listTriage(db, { projectId: project.id, limit });
    // One batch answer for every row; a branches object without it (a fake) is asked per row.
    const mergedTips = branches?.mergedAmong
      ? await branches.mergedAmong(project.path, triageRows.map((r) => r.tipSha)).catch(() => new Set())
      : null;
    // One for-each-ref answers "does this branch still exist" for every row; a fake without it, or a failure, asks per row.
    // Asked only once a row is not merged, so an all-merged page costs nothing extra.
    let live;
    const liveSet = async () => {
      if (live === undefined) live = branches?.liveBranches ? await branches.liveBranches(project.path).catch(() => null) : null;
      return live;
    };
    for (const r of triageRows) {
      let ownerAction = 'waiting';
      if (r.outcome === 'auto-merged') ownerAction = 'auto-merged';
      else if (branches) {
        if (mergedTips ? mergedTips.has(r.tipSha) : await branches.isAncestor(project.path, r.tipSha).catch(() => false)) ownerAction = 'merged';
        else if (!((await liveSet())?.has(r.branch) ?? await branches.tipOf(project.path, r.branch).then(() => true, () => false))) ownerAction = 'discarded';
      }
      rows.push({
        ...triageView(r), branch: r.branch, beadId: r.beadId, title: titleOf(project.id, r.beadId),
        tipSha: r.tipSha, mode: r.mode, createdAt: r.createdAt, ownerAction,
      });
    }
    res.json({ rows });
  });

  app.get('/api/v2/projects/:id/branches', async (req, res) => {
    if (!needProjects(res) || !needBranches(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    try {
      const rows = await branches.list(project.path);
      const hooksDir = runHooksDir(project.id);
      const out = [];
      for (const r of rows) {
        let title = null;
        let note = { first: null, gates: null };
        if (r.beadId) {
          // A bead bd cannot read (deleted, or a busy database) loses its title
          // and its verdict — not its row. A branch that exists is work sitting
          // in the repository whether or not its bead can be found.
          const bead = await beads.get(project, r.beadId).catch(() => null);
          title = bead?.title ?? null;
          note = noteVerdict(bead?.notes);
        }
        let leakBlocked = null;
        if (branches.checkLeak) {
          const leak = await branches.checkLeak(project.path, r.branch, { hooksDir })
            .catch((err) => ({ ok: false, reason: err?.message ?? String(err) }));
          if (!leak.ok) leakBlocked = leak.reason || 'leak-check refused branch';
        }
        out.push({ ...r, title, note, leakBlocked, triage: triageForTip(db, project.id, r.branch, r.tipSha) });
      }
      res.json({ branches: out });
    } catch (err) {
      res.status(502).json({ error: err?.message ?? String(err) });
    }
  });

  // What the branch changes, to read before a merge. Only reads, so approve() is not asked.
  // Paths and patch are the branch's own text: untrusted, JSON only.
  app.get('/api/v2/projects/:id/branches/:name/diff', async (req, res) => {
    if (!needProjects(res) || !needBranches(res)) return;
    const project = getProject(db, req.params.id);
    const branch = branchName(req);
    if (!project || !branch) return res.status(404).json({ error: 'not found' });
    try {
      res.json(await branchDiff(branches, project.path, branch));
    } catch (err) {
      const status = err?.code === 'unknown-branch' ? 404 : 502;
      res.status(status).json({ error: err?.message ?? String(err), code: err?.code ?? null });
    }
  });

  app.post('/api/v2/projects/:id/branches/:name/merge', async (req, res) => {
    if (!needProjects(res) || !needBranches(res)) return;
    const project = getProject(db, req.params.id);
    const branch = branchName(req);
    // Refused BEFORE approve(): a dialog for a request the server was going to
    // refuse anyway is a way to train a reflexive yes.
    if (!project || !branch) return res.status(404).json({ error: 'not found' });
    if (isRefTampered(db, project.id)) {
      return res.status(409).json({
        code: 'ref-tampered',
        error: 'a bead run moved protected git refs in this repo; inspect and clear the warning before merging',
      });
    }
    if (branches.sensitivePaths) {
      let paths;
      try {
        paths = await branches.sensitivePaths(project.path, branch);
      } catch (err) {
        const status = err?.code === 'unknown-branch' ? 404 : 502;
        return res.status(status).json({ error: err?.message ?? String(err), code: err?.code ?? null });
      }
      if (paths.length > 0) {
        return res.status(409).json({
          code: 'sensitive-paths',
          paths,
          error: `this branch changes files that run code on your machine or set LaunchBox's own limits (${paths.join(', ')}); review and merge it by hand`,
        });
      }
    }
    if (branches.checkLeak) {
      let leak;
      try {
        leak = await branches.checkLeak(project.path, branch, { hooksDir: runHooksDir(project.id) });
      } catch (err) {
        const status = err?.code === 'unknown-branch' ? 404 : 502;
        return res.status(status).json({ error: err?.message ?? String(err), code: err?.code ?? null });
      }
      if (!leak.ok) {
        return res.status(409).json({
          code: 'leak-check',
          error: `leak-check refused ${branch}: ${leak.reason}`,
        });
      }
    }
    if (!await approve(req, res, {
      action: 'branch.merge',
      detail: `merge ${branch} into main in “${clampName(project.name)}”`,
      grace: false,
    })) return;
    try {
      res.json(await branches.mergeFastForward(project.path, branch));
    } catch (err) {
      const status = err?.code === 'unknown-branch' ? 404
        : ['dirty', 'not-ff', 'guard-files'].includes(err?.code) ? 409 : 502;
      res.status(status).json({ error: err?.message ?? String(err), code: err?.code ?? null });
    }
  });

  // The seal on LaunchBox's own limits (lib/guard-files.js, claude-scheduler-2g5). While it does
  // not match, no bead or reviewer run starts. Approved only at a start (lib/live-check.js):
  // a page a bead may have written cannot be where its change is approved.
  app.get('/api/v2/guards', (req, res) => {
    res.json(guardStatus());
  });

  app.delete('/api/v2/projects/:id/branches/:name', async (req, res) => {
    if (!needProjects(res) || !needBranches(res)) return;
    const project = getProject(db, req.params.id);
    const branch = branchName(req);
    if (!project || !branch) return res.status(404).json({ error: 'not found' });
    if (!await approve(req, res, {
      action: 'branch.discard',
      detail: `delete ${branch} in “${clampName(project.name)}”`
        + `${req.body?.force ? ' and discard its unmerged commits' : ''}`,
      grace: false,
    })) return;
    try {
      res.json(await branches.remove(project.path, branch, { force: !!req.body?.force }));
    } catch (err) {
      const status = err?.code === 'unknown-branch' ? 404 : err?.code === 'unmerged' ? 409 : 502;
      res.status(status).json({ error: err?.message ?? String(err), code: err?.code ?? null });
    }
  });

  // "projectId|beadId" -> the stranded run whose bead /release freed. The poller
  // learns of it only at its next read of bd; until then the row would still stand
  // there. Bound to the run: a later run that strands the bead again is new.
  const freedRuns = new Map();
  const strandedResolved = (projectId, beadId) => {
    const freed = freedRuns.get(`${projectId}|${beadId}`);
    return (!!freed && latestBeadRun(db, projectId, beadId)?.runId === freed)
      || !!projects?.strandedResolved?.(projectId, beadId);
  };

  // GET /api/v2/inbox (claude-scheduler-btv.22) — waiting to merge + handed
  // back, across every registered project. lib/inbox.js is the one definition
  // of the needs-me count; without a branches engine the count would be short
  // with no sign, so it is 501 like the per-project branch routes.
  app.get('/api/v2/inbox', async (req, res) => {
    if (!needBranches(res)) return;
    try {
      res.json(await inboxItems(db, { branches, readyIdsFor: projects?.readyIdsFor, strandedResolved }));
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err) });
    }
  });

  // GET /api/v2/today (claude-scheduler-6ei.2) — the v3 Today page in one
  // answer. This route only reads; the rules are lib/today.js, and what waits or
  // was handed back is inboxItems(), so Today and the Inbox cannot disagree.
  //
  // The gates verdict is the one fact that costs a `bd` call: one for each project
  // with a branch not read yet. It is remembered for the tip and the run it was
  // read at, a few minutes at most (a person can edit notes).
  const GATES_TTL_MS = 5 * 60_000;
  let gatesSeen = new Map();
  async function withGates(waiting, projectById) {
    const next = new Map();
    const byProject = Map.groupBy(waiting, (w) => w.projectId);
    const lists = await Promise.all([...byProject].map(async ([projectId, rows]) => {
      const out = rows.map((w) => {
        const last = w.beadId ? latestBeadRun(db, projectId, w.beadId) : null;
        const key = beads && w.beadId && BEAD_ID_RE.test(w.beadId)
          ? JSON.stringify([projectId, w.branch, w.tipSha, last?.runId ?? null]) : null;
        const seen = key ? gatesSeen.get(key) : null;
        return { key, seen: seen && clock() - seen.readAt <= GATES_TTL_MS ? seen : null, row: { ...w, at: last?.finishedAt ?? null, gates: null, gatesError: null } };
      });
      const unread = out.filter((o) => o.key && !o.seen);
      if (unread.length) {
        try {
          const found = new Map((await beads.getMany(projectById.get(projectId), [...new Set(unread.map((o) => o.row.beadId))])).map((b) => [b.id, b]));
          for (const o of unread) o.seen = { gates: noteVerdict(found.get(o.row.beadId)?.notes).gates, readAt: clock() };
        } catch (err) {
          for (const o of unread) o.row.gatesError = err?.message ?? String(err);
        }
      }
      for (const { key, seen, row } of out) if (seen) { next.set(key, seen); row.gates = seen.gates; }
      return out.map((o) => o.row);
    }));
    gatesSeen = next;
    return lists.flat();
  }

  app.get('/api/v2/today', async (req, res) => {
    if (!needBranches(res)) return;
    try {
      const inbox = await inboxItems(db, { branches, readyIdsFor: projects?.readyIdsFor, strandedResolved });
      const registered = listProjects(db);
      const waiting = await withGates(inbox.waiting, new Map(registered.map((p) => [p.id, p])));

      const nowMs = clock();
      const nowIso = new Date(nowMs).toISOString();
      const jobs = listJobs(db);
      const rows = registered.map((p) => {
        const { config } = parseProjectConfig(p.config ?? {});
        return {
          id: p.id, name: p.name, path: p.path, state: p.state, heldAt: p.heldAt, lastError: p.lastError,
          enabled: config?.enabled, autoLabel: config?.autoLabel, readyIds: projects?.readyIdsFor?.(p.id) ?? null,
        };
      });
      const readyByProject = rows.map((p) => {
        const ids = p.readyIds ? [...p.readyIds] : null;
        return {
          ...p, ids, count: projects?.readyFor?.(p.id)?.count ?? null,
          leased: listLeases(db, { projectId: p.id, state: 'held' }).map((l) => l.beadId),
          capped: (ids ?? []).filter((id) => retryCapped(db, p.id, id, nowMs).capped),
        };
      });

      const from = getSetting(db, 'prevVisitAt') || null;
      const since = new Date(from ? Date.parse(from) : nowMs - DEFAULT_SINCE_MS).toISOString();
      const ended = db.prepare(`SELECT id, jobId, status, beadOutcome, finishedAt FROM runs WHERE finishedAt > ?`).all(since);
      // SQLite takes the other columns from the row that holds the MAX.
      const latest = db.prepare(`SELECT id, jobId, status, exitCode, MAX(finishedAt) AS finishedAt FROM runs
        WHERE finishedAt IS NOT NULL AND status != 'skipped' GROUP BY jobId`).all();

      const failedRuns = failedJobRuns({ runs: latest, jobs });
      const dismissed = new Set(failedRuns.map(({ run }) => run.id).filter((id) => dismissedAt(db, id)));

      res.json({
        asOf: nowIso,
        since: sinceSummary({
          runs: ended, jobs, projects: rows, from, now: nowMs,
          titleOf: beadTitles(db, new Map(rows.map((p) => [p.id, p.name]))),
        }),
        next: nextSummary({
          overviewNext24h: next24hOf({
            jobs, windows: windows(), pauseMode: pause?.mode() ?? 'off', nowIso, nowMs,
            budgetFor: (job) => {
              const budgetExplain = policy.explain(job);
              return { blocked: !!budgetExplain.blocked, budget: liveBudgetReason(budgetExplain) };
            },
          }),
          readyByProject, pause: pause?.status() ?? null, budget: liveBudgetReason(policy.explain()),
        }),
        needs: needsList({ inbox: { ...inbox, waiting }, failedRuns, projects: rows, dismissed }),
        errors: inbox.errors,
      });
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err) });
    }
  });

  // POST /api/v2/runs/:id/dismiss (claude-scheduler-6ei.3) — the owner has read
  // this failure: it leaves Today's needs list. Token only, it starts nothing.
  // A second call keeps the first time.
  app.post('/api/v2/runs/:id/dismiss', (req, res) => {
    const runId = req.params.id;
    if (!RUN_ID_RE.test(runId)) return res.status(400).json({ error: 'invalid run id' });
    const run = getRun(db, runId);
    if (!run) return res.status(404).json({ error: 'not found' });
    if (run.status !== 'fail' && run.status !== 'timeout') return res.status(409).json({ error: 'run did not fail' });
    let at = dismissedAt(db, runId);
    if (!at) recordDismissed(db, runId, at = new Date(clock()).toISOString());
    res.json({ ok: true, runId, at });
  });

  // POST /api/v2/projects/:id/beads/:beadId/hold (claude-scheduler-btv.23) —
  // a handed-back bead is open and in `bd ready`, so the scheduler retries it
  // by itself; Hold defers it HOLD_DAYS and takes it off the Inbox. The token
  // gate above has already run; everything bd could be handed is checked here
  // before it runs, so a refusal leaves no partial state.
  app.post('/api/v2/projects/:id/beads/:beadId/hold', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    const beadId = req.params.beadId;
    // Never a flag: a leading '-' would be read by bd as an option, not an id.
    if (!BEAD_ID_RE.test(beadId)) return res.status(400).json({ error: 'invalid bead id' });
    if (!project || !knownBead(db, project.id, beadId)) return res.status(404).json({ error: 'not found' });
    const at = new Date();
    const until = new Date(at.getTime() + HOLD_DAYS * 24 * 60 * 60 * 1000).toISOString();
    try {
      const r = await beads.defer(project, beadId, until);
      if (!r.ok) return res.status(r.busy ? 503 : 502).json({ error: r.reason, busy: r.busy });
    } catch (err) {
      return res.status(502).json({ error: err?.message ?? String(err), busy: false });
    }
    recordHold(db, project.id, beadId, { at: at.toISOString(), until });
    res.json({ ok: true, projectId: project.id, beadId, until });
  });

  // POST /api/v2/projects/:id/beads/:beadId/retry — token only, no approve():
  // like /poll it starts nothing the poller would not, apart from stepping past
  // the retry cap once (D1). Body { runId }: the hand-back the owner saw.
  app.post('/api/v2/projects/:id/beads/:beadId/retry', async (req, res) => {
    if (!needProjects(res)) return;
    const beadId = req.params.beadId;
    const runId = req.body?.runId;
    const bad = (error) => res.status(400).json({ error, code: 'invalid' });
    if (!BEAD_ID_RE.test(beadId)) return bad('invalid bead id');
    if (typeof runId !== 'string' || !runId || runId.length > 128) return bad('runId must be a non-empty string of at most 128 characters');
    const project = getProject(db, req.params.id);
    if (!project || !knownBead(db, project.id, beadId)) return res.status(404).json({ error: 'not found', code: 'not-found' });
    try {
      const out = await retryBead(project.id, beadId, { runId });
      res.status(out.status).json(out.body);
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err), code: 'error' });
    }
  });

  // POST /api/v2/projects/:id/beads/:beadId/answer (claude-scheduler-6ei.5) — the
  // owner answers a hand-back: note the text on the bead, then retry it. Token only,
  // like /retry. Body { runId, text }. `noted` says whether the note landed, so a
  // refused retry is never read as a lost answer.
  app.post('/api/v2/projects/:id/beads/:beadId/answer', async (req, res) => {
    if (!needProjects(res)) return;
    const beadId = req.params.beadId;
    const { runId, text } = req.body ?? {};
    const bad = (error) => res.status(400).json({ error, code: 'invalid' });
    if (!BEAD_ID_RE.test(beadId)) return bad('invalid bead id');
    if (typeof runId !== 'string' || !runId || runId.length > 128) return bad('runId must be a non-empty string of at most 128 characters');
    if (typeof text !== 'string' || !text.trim()) return bad('text must not be empty');
    const prefix = `Answer from the owner, ${localMinute(new Date())}: `;
    // beads.note() silently cuts the whole note, prefix included, at this length.
    const maxText = BEAD_NOTE_MAX - prefix.length;
    if (text.length > maxText) return bad(`text must be at most ${maxText} characters`);
    const project = getProject(db, req.params.id);
    if (!project || !knownBead(db, project.id, beadId)) return res.status(404).json({ error: 'not found', code: 'not-found' });
    // retryBead() checks this too, but only after the note would be written.
    if (latestBeadRun(db, project.id, beadId)?.runId !== runId) {
      return res.status(409).json({ error: 'this bead has a newer run than the one you saw', code: 'changed' });
    }
    let noted = false;
    try {
      const note = await beads.note(project, beadId, prefix + text);
      if (!note.ok) return res.status(502).json({ error: note.reason, code: 'note-failed', busy: note.busy, noted });
      noted = true;
      const out = await retryBead(project.id, beadId, { runId });
      res.status(out.status).json({ ...out.body, noted });
    } catch (err) {
      res.status(500).json({ error: err?.message ?? String(err), code: 'error', noted });
    }
  });

  // ---- Give a ready bead to LaunchBox, or take it back (claude-scheduler-6ei.6).
  // Both only touch the label. What starts a bead is still the poller, and it
  // looks at active projects only.

  // The label the poller will look for: the file as it is now, with what the owner
  // approved kept for an active project. Answers the 409 itself and returns null
  // when there is no usable one.
  async function autoLabelOf(project, res) {
    const stored = project.config ?? {};
    const parsed = parseProjectConfig(await projects.readDeclaration(project.id) ?? stored);
    const label = parsed.ok ? pinDeclaration(project, stored, parsed.config).config.autoLabel : null;
    if (isOneLabel(label)) return label;
    const error = parsed.ok
      ? `${CONFIG_FILE}: autoLabel must be one label, without a comma or a quote`
      : parsed.errors.join('; ');
    res.status(409).json({ error, code: 'no-config' });
    return null;
  }

  const bdFailed = (res, { busy, reason, message }) => res.status(busy ? 503 : 502)
    .json({ error: reason ?? message, code: busy ? 'busy' : 'bd-failed', busy: !!busy });

  app.get('/api/v2/projects/:id/ready-all', async (req, res) => {
    if (!needProjects(res)) return;
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found', code: 'not-found' });
    try {
      const label = await autoLabelOf(project, res);
      if (!label) return;
      const [rows, taken] = await Promise.all([beads.readyAll(project), beads.taken(project)]);
      res.json({
        // LaunchBox's own runs are on the page already, from GET /api/jobs.
        taken: taken.filter((b) => !isSchedulerActor(b.assignee)).map((b) => ({ id: b.id, title: b.title, holder: b.assignee, since: b.startedAt })),
        beads: rows.map((b) => ({
          id: b.id, title: b.title, priority: b.priority, given: b.labels.includes(label), ...fitOf(b),
        })),
      });
    } catch (err) {
      bdFailed(res, err);
    }
  });

  // Body { on }. Giving asks for Touch ID, because on an active project it lets
  // an agent run; taking back only narrows, so the token is enough.
  app.put('/api/v2/projects/:id/beads/:beadId/given', async (req, res) => {
    if (!needProjects(res)) return;
    const beadId = req.params.beadId;
    const on = req.body?.on;
    const refuse = (status, code, error) => res.status(status).json({ error, code });
    if (!BEAD_ID_RE.test(beadId)) return refuse(400, 'invalid', 'invalid bead id');
    if (typeof on !== 'boolean') return refuse(400, 'invalid', '`on` must be true or false');
    const project = getProject(db, req.params.id);
    if (!project) return refuse(404, 'not-found', 'not found');
    try {
      const label = await autoLabelOf(project, res);
      if (!label) return;
      const bead = await beads.get(project, beadId);
      if (!bead) return refuse(404, 'not-found', 'not found');
      if (on) {
        if (bead.type === 'epic') return refuse(409, 'epic', 'an epic cannot be given; give its beads instead');
        const ready = await beads.readyAll(project);
        if (!ready.some((b) => b.id === beadId)) return refuse(409, 'not-ready', 'this bead is not ready');
      }
      if (bead.labels.includes(label) !== on) {
        if (on && !await approve(req, res, {
          action: 'bead.give',
          detail: `give the bead ${beadId} “${clampName(bead.title)}” in “${clampName(project.name)}” to LaunchBox, so an agent can run it unattended`,
          grace: true,
        })) return;
        const out = await beads.setLabel(project, beadId, label, on);
        if (!out.ok) return bdFailed(res, out);
      }
      res.json({ ok: true, projectId: project.id, beadId, given: on });
    } catch (err) {
      bdFailed(res, err);
    }
  });

  // POST /api/v2/projects/:id/beads/:beadId/release (claude-scheduler-6ei.7): hand
  // back a bead whose run died holding the claim. Body { runId }: the stranded run
  // the owner saw. Token only, like /retry: it starts nothing itself. beads.release()
  // may only ever undo our own claim, so everything is checked before it.
  app.post('/api/v2/projects/:id/beads/:beadId/release', async (req, res) => {
    if (!needProjects(res)) return;
    const beadId = req.params.beadId;
    const runId = req.body?.runId;
    const refuse = (status, code, error) => res.status(status).json({ error, code });
    if (!BEAD_ID_RE.test(beadId)) return refuse(400, 'invalid', 'invalid bead id');
    if (typeof runId !== 'string' || !runId || runId.length > 128) return refuse(400, 'invalid', 'runId must be a non-empty string of at most 128 characters');
    const project = getProject(db, req.params.id);
    if (!project || !knownBead(db, project.id, beadId)) return refuse(404, 'not-found', 'not found');
    // What our own rows say against it, or null.
    const blocked = () => {
      const latest = latestBeadRun(db, project.id, beadId);
      if (latest?.runId !== runId) return ['changed', 'this bead has a newer run than the one you saw'];
      if (latest.beadOutcome !== 'stranded') return ['not-stranded', 'this bead is not stuck'];
      const live = ['running', 'queued'].some((status) => listRuns(db, { status, limit: 500 }).some((r) => {
        const params = getJob(db, r.jobId)?.params;
        return params?._projectId === project.id && params._beadId === beadId;
      }));
      if (live || getLease(db, project.id, beadId)?.state === 'held') return ['running', 'this bead still belongs to a run'];
      return null;
    };
    try {
      const before = blocked();
      if (before) return refuse(409, ...before);
      const bead = await beads.get(project, beadId);
      if (!bead) return refuse(404, 'not-found', 'not found');
      if (!isSchedulerActor(bead.assignee)) return refuse(409, 'not-ours', `this bead is held by ${bead.assignee ?? 'nobody'}, not by LaunchBox`);
      // A closed bead keeps its assignee, and release() would reopen it.
      if (bead.status !== 'in_progress' && bead.status !== 'open') return refuse(409, 'not-claimed', `this bead is ${bead.status}, not in progress`);
      // Again: a run may have taken the bead while bd was read.
      const meanwhile = blocked();
      if (meanwhile) return refuse(409, ...meanwhile);
      const out = await beads.release(project, beadId);
      if (!out.ok) return bdFailed(res, out);
      freedRuns.set(`${project.id}|${beadId}`, runId);
      res.json({ ok: true, projectId: project.id, beadId });
    } catch (err) {
      bdFailed(res, err);
    }
  });

  // ---- Project hold (frontdesk changes, Task 5). A held project starts no
  // beads (see projects.js); `phoneMayUnhold` is the owner's switch that lets
  // a token-only caller (the phone broker) lift it. Order everywhere: validate,
  // then authorize, then write. Every approval is grace: false, because a grace
  // window is bound to the token and the broker shares the UI's token.
  app.post('/api/v2/projects/:id/hold', (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    // A held project keeps its first time.
    const held = project.heldAt ? project : setProjectHold(db, project.id, new Date().toISOString());
    awake?.refresh();
    res.json({ ok: true, projectId: project.id, heldAt: held.heldAt, phoneMayUnhold: held.phoneMayUnhold });
  });

  app.delete('/api/v2/projects/:id/hold', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    let via = 'none';
    if (project.heldAt) {
      if (project.phoneMayUnhold) via = 'switch';
      else {
        // Decided before asking: no Touch ID sheet for a caller that is not at the Mac.
        if (req.body?.atMac !== true) {
          return res.status(403).json({ error: 'this hold can be lifted only at the Mac', code: 'unhold-needs-mac' });
        }
        if (!await approve(req, res, {
          action: 'project.unhold',
          detail: `lift the hold on “${project.name}” so it can start beads again`,
          grace: false,
        })) return;
        via = 'touch-id';
      }
      setProjectHold(db, project.id, null);
      awake?.refresh();
    }
    res.json({ ok: true, projectId: project.id, heldAt: null, via });
  });

  app.put('/api/v2/projects/:id/phone-unhold', async (req, res) => {
    const project = getProject(db, req.params.id);
    if (!project) return res.status(404).json({ error: 'not found' });
    const allowed = req.body?.allowed;
    if (typeof allowed !== 'boolean') return res.status(400).json({ error: '`allowed` must be true or false' });
    if (allowed !== project.phoneMayUnhold) {
      // Turning it off only narrows what the phone can do: token alone.
      if (allowed && !await approve(req, res, {
        action: 'project.phone-unhold',
        detail: `let the phone lift a hold on “${project.name}” without Touch ID`,
        grace: false,
      })) return;
      setPhoneMayUnhold(db, project.id, allowed);
      awake?.refresh();
    }
    res.json({ ok: true, projectId: project.id, phoneMayUnhold: allowed });
  });

  // ------------------------------------------------- v2: plan candidates
  // GET /api/v2/plan-candidates (claude-scheduler-btv.12, D2) — the ONE
  // additive endpoint the /v2 epic still needed, and the bead authorised it in
  // advance ("additive endpoints if the existing burst API lacks preview").
  //
  // What was actually missing: the burn-down planner's whole premise is that
  // you choose WHICH jobs may spend, which means seeing each job's learned
  // per-run cost and whether the guard would refuse it *before* asking for a
  // plan. Both facts existed only inside `POST /api/budget/plan`'s
  // `assumptions[]` — English sentences, and only for jobs already chosen. A
  // UI deriving either by parsing that prose is the coupling
  // claude-scheduler-ddu exists to stop, so the numbers are served as numbers.
  //
  // Nothing here re-derives a decision: `avgDeltaForJob` is the same cost
  // history `budget.plan()` uses, `policy.explain(job).blocked` is the guard's
  // own sentence, and `decodeReason` (above) only decomposes it — the same
  // decoder /api/v2/overview already uses, so the two cannot word one reason
  // two ways. Additive: nothing existing reads this and nothing existing
  // changed to serve it.
  const PLANNABLE_WINDOWS = ['five_hour', 'seven_day'];

  app.get('/api/v2/plan-candidates', (req, res) => {
    const window = PLANNABLE_WINDOWS.includes(req.query.window) ? req.query.window : PLANNABLE_WINDOWS[0];
    const snap = usage?.snapshot() ?? null;
    const w = snap?.windows?.[window] ?? null;

    const jobs = listJobs(db).map((job) => {
      const { samples, median } = avgDeltaForJob(db, job.id);
      const measured = median?.[window];
      // Same test budget.plan() applies: a zero or missing median is not a
      // measurement, it is the absence of one.
      const learned = typeof measured === 'number' && measured > 0;
      // A bead-backed row is not plannable, and this is a safety rule rather
      // than a tidiness one — see POST /api/budget/plan's comment. Reported so
      // the dialog can show it excluded WITH the reason instead of silently
      // omitting it, which would look like a bug.
      const beadId = job.params?._beadId ?? null;
      return {
        id: job.id,
        name: job.name,
        type: job.type,
        enabled: job.enabled,
        plannable: !beadId && !isTriageJob(job),
        notPlannable: beadId ? { code: 'bead_backed', beadId, message: NOT_PLANNABLE }
          : isTriageJob(job) ? { code: 'triage_run', message: NOT_PLANNABLE_TRIAGE } : null,
        costPct: Number((learned ? measured : ASSUMED_COST_PCT).toFixed(3)),
        samples,
        source: learned ? 'learned' : 'assumed',
        // The same condition budget.plan() uses to set `confidence: 'low'`,
        // reported per job so the dialog can say WHICH job is the soft number
        // rather than flagging the whole plan and leaving the reader guessing.
        lowConfidence: !learned || samples < MIN_SAMPLES,
        blocked: liveBudgetReason(policy.explain(job)),
      };
    });

    res.json({
      window,
      asOf: new Date().toISOString(),
      // The usage half the dialog needs to say "currently at X%, so ~Y% to
      // spend" without a second call. `null` when the probe has no reading —
      // distinct from 0, and the dialog must not render one as the other.
      usage: w ? {
        percent: typeof w.percent === 'number' ? w.percent : null,
        resetsAt: w.resetsAt ?? null,
        checkedAt: snap?.checkedAt ?? null,
      } : null,
      assumedCostPct: ASSUMED_COST_PCT,
      minSamples: MIN_SAMPLES,
      slotMax: PLAN_SLOT_MAX,
      jobs,
    });
  });

  // Settings: core {paused, home} + per-extension blocks from each ext's
  // `settings` field specs (defaults applied on read, validated on write).
  const extSettingsOut = () => Object.fromEntries([...extensions.values()]
    .filter((e) => e.settings?.length)
    .map((e) => [e.id, Object.fromEntries(e.settings.map((s) => {
      const raw = getSetting(db, s.key, null);
      const v = raw == null ? s.default ?? null : s.type === 'number' ? Number(raw) : raw;
      return [s.key, v];
    }))]));

  app.get('/api/settings', (req, res) => {
    res.json({
      // `paused` is the v1 alias, true for any mode other than off.
      paused: pause ? pause.mode() !== 'off' : getSetting(db, 'paused', '0') === '1',
      pauseMode: pause?.mode() ?? (getSetting(db, 'paused', '0') === '1' ? 'hold' : 'off'),
      softGraceMs: Number(getSetting(db, 'softGraceMs', DEFAULT_SOFT_GRACE_MS)) || DEFAULT_SOFT_GRACE_MS,
      home: process.env.HOME || '',
      usagePollSec: Number(getSetting(db, 'usagePollSec', DEFAULT_POLL_SEC)) || DEFAULT_POLL_SEC,
      usageShow: usageShow(),
      usageWarnPct: usageWarnPct(),
      usageCritPct: usageCritPct(),
      awakeResetLeadMin: Number(getSetting(db, 'awakeResetLeadMin', DEFAULT_RESET_LEAD_MIN)) || DEFAULT_RESET_LEAD_MIN,
      // Task sources (M4a). `bdPath` is pinned deliberately: bd shipped ~93
      // releases in 9 months with a breaking change, so which binary we talk to
      // is a setting, not a lookup.
      projectRoots: getSetting(db, 'projectRoots', ''),
      beadsPollSec: beadsPollSec(),
      bdPath: bdPathSetting(),
      worktreeRoot: worktreeRootSetting(),
      // How far apart a burst spaces its attempts. It is a floor, not a target:
      // spacing is what stops a burst spending its whole slice in three minutes,
      // and it keeps attempts far enough apart that the usage reading driving the
      // ceiling has actually refreshed between them.
      burstMinGapMin: Number(getSetting(db, 'burstMinGapMin', BURST_DEFAULTS.burstMinGapMin)) || BURST_DEFAULTS.burstMinGapMin,
      // Read-only. lib/approval.js's available() reports `degraded` on a
      // non-macOS host: the Touch ID gate fails OPEN there (see its comment),
      // so every high-power action (job create/edit, executable-path changes,
      // activation, deletes) proceeds with NO approval prompt at all. Without
      // this the only record of that was a console.warn at boot — nothing a
      // browser user would ever see. Never written by PUT /api/settings.
      approvalDegraded: approval ? approval.available().degraded === true : false,
      approvalDegradedReason: approval && approval.available().degraded ? approval.available().reason : null,
      ...policy.settings(),
      extensions: extSettingsOut(),
    });
  });

  function planSettingsWrites(b) {
    const writes = new Map();
    // Usage keys are core, not per-extension: M2's guard and M4's planner read
    // the same numbers, so they can't belong to any one job type.
    if ('usagePollSec' in b) {
      const n = Number(b.usagePollSec);
      if (!Number.isFinite(n) || n < POLL_FLOOR_SEC || n > 3600) {
        return { error: { errors: [`usagePollSec must be ${POLL_FLOOR_SEC}-3600`] } };
      }
      writes.set('usagePollSec', Math.round(n));
    }
    if ('usageShow' in b) {
      if (!USAGE_SHOW_MODES.includes(b.usageShow)) {
        return { error: { errors: [`usageShow must be one of ${USAGE_SHOW_MODES.join('|')}`] } };
      }
      writes.set('usageShow', b.usageShow);
    }
    // The two display thresholds are validated as a *pair*, and neither is written
    // until both pass. Two reasons, both learned here:
    //  - crit must stay above warn or the amber band is unreachable, since the
    //    higher test wins first. Rejecting the inversion makes that impossible;
    //    clamping at render time would only hide it.
    //  - M4a shipped a settings PUT that persisted one key before a later check
    //    could reject the save, leaving the stored config half-applied.
    // An absent key falls back to what is stored, so sending only one still gets
    // checked against the other.
    if ('usageWarnPct' in b || 'usageCritPct' in b) {
      const pair = {
        usageWarnPct: 'usageWarnPct' in b ? Number(b.usageWarnPct) : usageWarnPct(),
        usageCritPct: 'usageCritPct' in b ? Number(b.usageCritPct) : usageCritPct(),
      };
      for (const [key, n] of Object.entries(pair)) {
        if (!Number.isFinite(n) || n < 1 || n > 99) return { error: { errors: [`${key} must be 1-99`] } };
      }
      if (Math.round(pair.usageCritPct) <= Math.round(pair.usageWarnPct)) {
        return { error: { errors: ['usageCritPct must be above usageWarnPct'] } };
      }
      for (const key of ['usageWarnPct', 'usageCritPct']) {
        if (key in b) writes.set(key, Math.round(pair[key]));
      }
    }
    // Budget guard keys — core for the same reason the usage keys are: the guard,
    // the planner and (later) the backlog all read these same numbers.
    for (const [key, min, max] of [['reserveFiveHourPct', 1, 100], ['reserveWeeklyPct', 1, 100], ['awakeResetLeadMin', 0, 240], ['burstMinGapMin', 1, 240]]) {
      if (!(key in b)) continue;
      const n = Number(b[key]);
      if (!Number.isFinite(n) || n < min || n > max) return { error: { errors: [`${key} must be ${min}-${max}`] } };
      writes.set(key, Math.round(n));
    }
    for (const key of ['budgetGuard', 'pauseOnWarning']) {
      if (key in b) writes.set(key, b[key] ? 1 : 0);
    }
    if ('extensions' in b) {
      for (const [extId, values] of Object.entries(b.extensions || {})) {
        const ext = extensions.get(extId);
        if (!ext?.settings?.length) return { error: { error: `unknown extension: ${extId}` } };
        if (!values || typeof values !== 'object' || Array.isArray(values)) {
          return { error: { errors: [`invalid settings for extension: ${extId}`] } };
        }
        const specs = ext.settings.filter((s) => s.key in values);
        const { params, errors } = validateFields(specs, values);
        if (errors.length) return { error: { errors } };
        for (const s of specs) writes.set(s.key, params[s.key]);
      }
    }
    // Task sources (M4a).
    if ('worktreeRoot' in b) {
      // Expanded for the same reason as projectRoots, and additionally because
      // `git worktree add` would happily create a directory called `~` in the cwd.
      const worktreeRoot = expandPath(b.worktreeRoot);
      if (!worktreeRoot) {
        return {
          error: { errors: [`worktreeRoot cannot be empty — bead runs always use a worktree (default: ${worktreesDir()})`] },
        };
      }
      // The spike measured this: a worktree created inside the primary checkout
      // shows up as `?? .worktrees/` in the human's `git status` — littering the
      // very checkout the worktree exists to keep clean. Cheap to catch here for
      // any repo we already know about.
      const inside = listProjects(db).find((p) => worktreeRoot === p.path || worktreeRoot.startsWith(p.path + '/'));
      // Already-stored values are grandfathered: rejecting a value the user is not
      // changing would wedge every future save behind an error about a field they
      // did not touch.
      if (inside && worktreeRoot !== (getSetting(db, 'worktreeRoot', '') || null)) {
        return {
          error: {
            errors: [`worktreeRoot must live outside every registered repo — ${worktreeRoot} is inside ${inside.path}, `
              + 'so the worktree would show up as untracked noise in that repo\'s git status'],
          },
        };
      }
      writes.set('worktreeRoot', worktreeRoot);
    }
    if ('beadsPollSec' in b) {
      const n = Number(b.beadsPollSec);
      if (!Number.isFinite(n) || n < BEADS_POLL_FLOOR_SEC || n > 3600) {
        return { error: { errors: [`beadsPollSec must be ${BEADS_POLL_FLOOR_SEC}-3600`] } };
      }
      writes.set('beadsPollSec', Math.round(n));
    }
    // Stored expanded and absolute. `~/dev` is what a human types (and what the
    // field suggests), but discovery hands these straight to readdir, which would
    // look for a directory literally named `~` and find nothing — and discovery
    // treats an absent root as "not an error", so the failure would be silent.
    if ('projectRoots' in b) {
      writes.set('projectRoots', String(b.projectRoots ?? '')
        .split(/[\n,]/).map((s) => expandPath(s)).filter(Boolean).join('\n'));
    }
    let bdPathChanged = false;
    if ('bdPath' in b) {
      const p = String(b.bdPath ?? '').trim() || 'bd';
      bdPathChanged = p !== bdPathSetting();
      writes.set('bdPath', p);
    }
    // How long a run gets to wind down before the ladder escalates to SIGTERM.
    if ('softGraceMs' in b) {
      const n = Number(b.softGraceMs);
      if (!Number.isFinite(n) || n < 1000 || n > 600_000) {
        return { error: { errors: ['softGraceMs must be 1000-600000'] } };
      }
      writes.set('softGraceMs', Math.round(n));
    }
    if ('paused' in b && !pause) writes.set('paused', b.paused ? '1' : '0');
    return { writes, bdPathChanged };
  }

  app.put('/api/settings', async (req, res) => {
    // Ordered validate -> approve -> write -> side-effects: every field is
    // checked before any Touch ID prompt fires or any SQLite key is persisted,
    // so a multi-field form save (or invalid executable change) leaves no
    // partial state behind.
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const plan = planSettingsWrites(b);
    if (plan.error) return res.status(400).json(plan.error);

    // The bypass the spec calls out: these settings name executables, so
    // repointing one makes every existing job run an attacker's binary — no job
    // created, no other gate touched. Checked after validation and before any
    // write, so a refusal cannot leave the config half-applied.
    //
    // ⚠️ It must consider BOTH shapes this route accepts. The first version of
    // this gate only looked at a top-level `req.body.claudePath`, which NOTHING
    // ever writes: `claudePath` is declared by the claude extension, so the real
    // write path is `{extensions:{claude:{claudePath}}}`.
    for (const change of executableChanges(db, extensions, b)) {
      if (!await approve(req, res, {
        action: 'settings.executable',
        detail: `change which ${change.label} program your scheduled work runs, from `
          + `\u201c${change.current}\u201d to \u201c${change.next}\u201d`,
        grace: false,
      })) return;
    }

    // claude-scheduler-3xc.11. These two decide where scheduled agents run.
    // Only an actual change asks: the form resubmits every field on every save,
    // and the stored-default worktreeRoot reads back as worktreesDir(). The
    // stored side is normalised like the submission, so a legacy `~/dev` or a
    // trailing slash is not mistaken for a change.
    const storedPaths = {
      worktreeRoot: expandPath(worktreeRootSetting()),
      projectRoots: projectRoots().map((p) => expandPath(p)).filter(Boolean).join('\n'),
    };
    for (const key of ['worktreeRoot', 'projectRoots']) {
      if (!plan.writes.has(key) || plan.writes.get(key) === storedPaths[key]) continue;
      const shown = (v) => String(v || '(none)').replace(/\n/g, ', ');
      if (!await approve(req, res, {
        action: 'settings.paths',
        detail: `change where scheduled agents run: ${key} from “${shown(storedPaths[key])}” `
          + `to “${shown(plan.writes.get(key))}”`,
        grace: false,
      })) return;
    }

    for (const [key, value] of plan.writes) setSetting(db, key, value);

    // A new interval takes effect now rather than after the old one elapses —
    // otherwise lowering it from an hour means waiting an hour to find out.
    if ('usagePollSec' in b && usage?.status().running) {
      usage.stop();
      usage.start({ immediate: false });
    }
    // A different binary may be a different version, and the adapter caches the
    // answer for the daemon's life — so forget it, or the mismatch banner would
    // keep reporting the binary we used to be pointed at.
    if (plan.bdPathChanged) beads?.resetVersion();
    if ('beadsPollSec' in b) projects?.restart();
    // The v1 alias, kept working: `paused: true` means what it always meant, which
    // is `hold`. Routed through the controller so both keys stay in step.
    if ('paused' in b && pause) {
      const wanted = b.paused ? 'hold' : 'off';
      // Don't demote a stronger mode: PUT {paused:true} while soft/hard is active
      // would otherwise quietly weaken the pause.
      if (!(b.paused && pause.mode() !== 'off')) pause.set({ mode: wanted });
    }
    awake?.refresh();
    res.json({ ok: true });
  });

  app.post('/api/cleanup', async (req, res) => {
    // No grace: a grace window is an attack window, and this is the action where
    // riding one would cost the most.
    if (!await approve(req, res, {
      action: 'cleanup',
      detail: 'delete every scheduled job, run history entry and log file this scheduler has stored',
      grace: false,
    })) return;
    runner.killAll();
    scheduler.stop();
    pause?.stop();
    for (const p of cleanupAll(db)) {
      try { unlinkSync(p); } catch {}
    }
    scheduler.start(); // no jobs left, but keeps instance consistent
    awake?.refresh();
    res.json({ ok: true });
  });

  app.post('/api/uninstall', async (req, res) => {
    if (!await approve(req, res, {
      action: 'uninstall',
      detail: 'remove the LaunchBox background service from this Mac',
      grace: false,
    })) return;
    res.status(202).json({ ok: true, message: 'uninstalling — daemon will exit' });
    awake?.stop();
    pause?.stop();
    uninstallFn({ runner, server: app.locals.server });
  });

  return app;
}

export async function main({ publicDir, dashboardFile = join(ROOT, DASHBOARD_FILE) } = {}) {
  const nodeProblem = nodeVersionProblem();
  if (nodeProblem) { console.error(nodeProblem); process.exit(1); }
  const blocked = legacyInstallBlocks({ legacy: legacyDataDir(), current: dataDir(), explicit: explicitDataDir() });
  if (blocked) { console.error(blocked); process.exit(1); }
  loadBeadRunSkill();
  ensureDirs();
  const db = openDb(dbPath());
  hardenDataFiles();
  failOrphanRuns(db);
  const extensions = await loadExtensions();
  for (const ext of extensions.values()) {
    try {
      ext.init?.({ getSetting: (k, d) => getSetting(db, k, d), setSetting: (k, v) => setSetting(db, k, v) });
    } catch (err) {
      console.error(`extension ${ext.id} init failed:`, err.message);
    }
  }
  // Created before the runner so runs can be sampled either side; started after
  // the scheduler because the first probe must never delay a fire.
  const agents = createAgents(extensions);
  const usage = createUsageMonitor({ db, agent: agents.main() });
  const budget = createBudgetPolicy({ db, usage });
  // The pause controller needs the runner (to drain it) and the runner needs the
  // controller (to refuse work) — so admit reads `pause` late, through the
  // closure, rather than the two being built in an impossible order.
  let pause = null;
  // The way out for a run that LaunchBox itself holds. Claude holds its own, so today this starts nothing.
  const locks = await startRunLocks(agents);
  const runner = createRunner({
    db,
    extensions,
    usage,
    proxyPort: locks.proxyPort,
    // Being paused outranks any budget reason, and is the more useful thing to
    // tell the user.
    admit: (job, trigger, opts) => pause?.gate(job, trigger, opts) ?? budget.admit(job, trigger, opts),
  });
  pause = createPauseController({ db, runner });
  pause.refresh(); // a timed pause that lapsed while the daemon was down ends now
  const scheduler = createScheduler({ db, runner, usage, pause });
  scheduler.start();
  usage.start();
  // awake.refresh() runs before `projects` exists; the closure reads it late.
  let projectsRef = null;
  const awake = createAwake({ db, runner, scheduler, usage, pause, workWaiting: () => projectsRef?.workWaiting() ?? false });
  awake.refresh();

  // Task sources (M4a). `bdPath` is read through a closure on every call so a
  // settings change takes effect without a restart.
  const beads = createBeads({ db, bdPath: () => getSetting(db, 'bdPath', 'bd') || 'bd' });
  const worktrees = createWorktrees();
  // The review queue's list/merge/delete over scheduler/* bead branches.
  const branches = createBranches();
  const projects = createProjects({ db, beads, runner, agents, worktrees, pause, branches, guards: guardProblem });
  projectsRef = projects;
  const unapproved = guardProblem();
  if (unapproved) console.warn(`guards: ${unapproved} — no bead run starts until then`);
  const triage = createTriage({ db, beads, branches, runner, agents, pause, intervalMs: projects.pollSec() * 1000 });
  wireTriage({ projects, triage });
  projects.events.on('change', () => awake.refresh());
  // A daemon that swallows these is a daemon that polls silently and tells nobody
  // why nothing ran. Busy is logged as the routine event it is, not as a fault.
  projects.events.on('busy', ({ projectId, consecutive }) =>
    console.log(`beads: ${projectId} database busy (${consecutive} in a row) — retrying next poll`));
  projects.events.on('warning', ({ projectId, message }) => console.warn(`beads: ${projectId} — ${message}`));
  projects.events.on('error', ({ projectId, message }) => console.error(`beads: ${projectId} — ${message}`));
  projects.events.on('started', ({ beadId, runId }) => console.log(`beads: started ${beadId} as run ${runId}`));
  projects.events.on('retry-now', ({ beadId, runId, capOverridden }) =>
    console.log(`beads: retry-now started ${beadId} as run ${runId}${capOverridden ? ', past the retry cap' : ''}`));
  projects.events.on('abandoned', ({ beadId, reason }) => console.log(`beads: skipped ${beadId} — ${reason}`));
  projects.events.on('claim-failed', ({ beadId, reason }) => console.warn(`beads: claim of ${beadId} failed — ${reason} (running anyway: our lease is the lock)`));
  projects.events.on('held', ({ mode, ready }) => console.log(`beads: schedule paused (${mode}) — ${ready} ready bead(s) left untouched`));
  projects.events.on('handed-back', ({ beadId, reason }) => console.log(`beads: handed ${beadId} back to the backlog — ${reason}`));
  // The loud one. A bead left in_progress is excluded from `bd ready` forever, so
  // this is the difference between "will retry" and "silently gone".
  projects.events.on('unclaim-failed', ({ beadId, reason, busy }) => console.error(
    `beads: COULD NOT hand ${beadId} back (${reason}) — it stays in_progress, which means bd ready will not `
    + `offer it again until someone runs: bd update ${beadId} --status open --assignee ""`
    + `${busy ? ' (the database was busy — worth retrying)' : ''}`));
  // Loud, like unclaim-failed, and for the same reason: the work is done but the
  // bead still reads `in_progress`, which `bd ready` excludes — so the scheduler
  // cannot see it again and only a human can finish the bookkeeping. Deliberately
  // NOT handed back, because a retry would redo completed work.
  projects.events.on('close-failed', ({ beadId, reason, busy, stranded }) => console.error(
    `beads: the work for ${beadId} finished but the bead could NOT be closed (${reason})`
    + `${stranded ? ` — it stays in_progress and hidden from bd ready. Close it yourself with: bd close ${beadId}` : ''}`
    + `${busy ? ' (the database was busy — worth retrying)' : ''}`));
  projects.events.on('finished', ({ beadId, status, closed }) =>
    console.log(`beads: ${beadId} finished ${status}${closed ? ' — closed' : ' — left open for retry'}`));
  projects.events.on('unfinished', ({ beadId, runId }) => console.log(
    `beads: ${beadId} — run ${runId} exited ok but never signalled completion, so the bead was returned to the backlog with a note`));
  projects.events.on('orphan-unresolved', ({ beadId, reason }) => console.warn(
    `beads: could not check orphaned bead ${beadId} after the restart (${reason}) — it may still be in_progress and hidden from bd ready`));

  // Same role as failOrphanRuns: a daemon that died mid-run left leases with no
  // live run behind them, and beads still `in_progress` from our claim — which
  // `bd ready` excludes, so the work in flight would be hidden forever.
  //
  // Called BEFORE `start()` and deliberately NOT awaited. `recoverOrphans`
  // synchronously captures the orphan list and releases exactly those leases, then
  // does the slow `bd` un-claiming in the background. Both halves matter: releasing
  // by key rather than by `WHERE state = 'held'` is what stops a live lease being
  // freed under a running poll, and getting the synchronous half in before the
  // interval is armed is what stops the poll seeing stale `held` rows.
  projects.recoverOrphans()
    .then((out) => {
      for (const r of out.filter((x) => x.handedBack)) console.log(`beads: returned ${r.beadId} to the backlog after a restart`);
    })
    .catch((err) => console.error(`beads: orphan recovery failed (${err?.message ?? err})`));
  projects.start();
  triage.start();

  // Bursts (M4). Started after the poller, and `resume()` rather than a fresh
  // start: a burst that was active when the daemon stopped keeps its timetable, so
  // a restart continues it instead of abandoning work the user confirmed. Slots
  // that passed while the process was down come due at once, and the ceiling is
  // re-measured on the first tick — so it cannot resume into a budget it has
  // already spent.
  const burst = createBurst({ db, usage, budget, projects, pause });
  burst.events.on('started', (b) => console.log(`burst: started — ${b.budgetPct}% of ${b.window} across ${b.slots.length} attempt(s) from ${b.startPct}%`));
  burst.events.on('finished', (b) => console.log(`burst: ${b.state} — ${b.reason} (${b.runs} run(s))`));
  burst.events.on('error', (err) => console.error(`burst: tick failed — ${err?.message ?? err}`));
  const resumed = burst.resume();
  if (resumed) console.log(`burst: resuming — ${resumed.slots.length} attempt(s) left of ${resumed.budgetPct}% of ${resumed.window}`);

  // M5: the sessions index over ~/.claude/projects. A missing directory is not
  // an error (Claude Code may simply never have run here) — createSessionIndex
  // only warns when something is listening, so this listener is what makes that
  // warning reach daemon.log instead of being silently dropped.
  // Overridable for the same reason as CS_APPROVAL_TIMEOUT_MS / CS_FORCE_PLATFORM
  // above: a sandboxed verification run needs a throwaway transcript root
  // rather than the real ~/.claude/projects. Never set outside a throwaway
  // CS_DATA.
  const sessions = agents.main().sessions.createIndex({ db, root: env('SESSIONS_ROOT') || undefined });
  sessions.events.on('error', (err) => console.warn(`sessions: ${err?.message ?? err}`));
  sessions.start();
  sessions.scan().catch((err) => console.error(`sessions: initial scan failed — ${err?.message ?? err}`));

  // The helper is compiled into the data dir by install.sh. Absent means gated
  // actions are refused, never allowed — except on a platform with no
  // authenticator at all, which lib/approval.js reports as degraded.
  const approval = createApproval({
    helperPath: join(dataDir(), 'bin', 'LaunchBox'),
    // Overridable so the batched verification session (docs/spikes/auth-verify.sh)
    // can exercise the timeout path in seconds instead of asking a human to sit
    // through 180s twice. The real default stays covered by a unit test with an
    // injected clock.
    timeoutMs: Number(env('APPROVAL_TIMEOUT_MS')) || undefined,
    // Same idea, for the degraded (non-macOS) path: there is no Linux box to
    // verify the Settings-tab notice against, so a sandboxed verification run
    // can force it without needing one. Never set outside a throwaway CS_DATA.
    platform: env('FORCE_PLATFORM') || undefined,
  });
  const av = approval.available();
  if (av.degraded) console.warn(`approval: ${av.reason} — high-power actions are NOT gated on this platform`);
  else if (!av.ok) console.warn(`approval: ${av.reason} — high-power actions will be REFUSED until install.sh is re-run`);
  // Event names must match lib/approval.js exactly. They did not: it emits
  // 'prompt' and 'approval', while these listeners were 'asked' and 'result' —
  // so both were dead and NOTHING about any approval, including a tamper
  // report, ever reached daemon.log. The unit test subscribed to the correct
  // names, so it passed while the only production consumer was inert.
  //
  // Deliberately never claims which factor was used: LocalAuthentication does
  // not report whether a fingerprint or a password satisfied the prompt.
  approval.events.on('prompt', (e) => console.log(`approval: asked — ${e.action ?? 'unknown'}: ${e.reason}`));
  approval.events.on('approval', (e) => {
    // `result` is the outcome name; this payload carries no `ok`. Reading the
    // wrong field logged every outcome as "null" — which is what a half-dead
    // audit line looks like.
    const line = `approval: ${e.action ?? 'unknown'} → ${e.result}${e.ms == null ? '' : ` (${e.ms}ms)`}`;
    if (['approved', 'graced', 'denied'].includes(e.result)) console.log(line);
    // A tampered or missing helper is the one outcome that must be loud: it means
    // the layer cannot be enforced at all right now.
    else console.warn(`${line}${e.message ? ` — ${e.message}` : ''}`);
  });

  // Resolved BEFORE createApp, which now needs it to pin the Origin. It used to be
  // declared after, and moving the use above the declaration cost a TDZ
  // ReferenceError that stopped the daemon booting at all — caught by running it.
  const port = Number(env('PORT')) || PORT_BASE;
  const dashboard = createDashboard({
    file: dashboardFile, root: sessions.root(), socket: join(dataDir(), 'sessions-dashboard.sock'),
    port: port + DASHBOARD_PORT_OFFSET, appPort: port,
  });
  const mac = createMacLoad({ db });
  mac.start();
  const messages = createAgentMessages({ db, mac });
  messages.start();
  const app = createApp({ db, runner, scheduler, extensions, awake, usage, budget, pause, projects, beads, branches, burst, sessions, approval, originPort: port, publicDir, dashboard, mac, messages });
  // Deliberately no callback arg here: Express's app.listen(port, host, cb) wraps
  // cb with once() and registers it via BOTH server.once('error', done) and
  // server.listen(..., done) — so on EADDRINUSE the "success" callback fires
  // too, printing a false "listening" line and writing a stale port file before
  // any error handler gets a say. Attaching 'listening'/'error' ourselves on the
  // bare server sidesteps that conflation. Caught by actually triggering the
  // busy-port path, not just reading the happy path.
  const server = app.listen(port, '127.0.0.1');
  server.on('listening', () => {
    // Publish the port we actually bound, so `launchbox open` builds a
    // URL that works even when CS_PORT moved it. The alternative — having the
    // CLI guess, or read a `port` setting nothing ever writes — sends the user
    // to the wrong port with a valid token, which reads as "the token is
    // broken". Written after listen so it only ever reflects a live daemon.
    try {
      writeFileSync(join(dataDir(), 'port'), `${port}\n`);
    } catch { /* a missing port file just means the CLI falls back */ }
    console.log(`launchbox on http://127.0.0.1:${port} · extensions: ${[...extensions.keys()].join(', ')}`);
  });
  // Fail fast on a busy port instead of silently drifting to another one — a
  // server that auto-increments is how two projects end up driving each
  // other's app. Whoever wants a different port sets CS_PORT explicitly.
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`launchbox: port ${port} is already in use — refusing to fall back to another port.`);
      console.error('Free it (`lsof -ti:' + port + '` then inspect before killing), or set CS_PORT to bind elsewhere.');
      process.exit(1);
    }
    throw err;
  });
  app.locals.server = server;
  return server;
}

// Directly only for a throwaway data dir (tests, QA). The real one goes through start.mjs, which
// asks the owner about changed files before this one is loaded.
if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  if (explicitDataDir()) main();
  else { console.error('Start LaunchBox with:  npm start'); process.exit(1); }
}
