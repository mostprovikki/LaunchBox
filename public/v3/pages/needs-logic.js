// The things that need you, as plain values: no page, no markup (needs.js draws and
// escapes). An item is one of GET /api/v2/today's needs.items (needsList in lib/today.js).
// The kinds and their actions are the table in docs/design/v3/README.md, section 2;
// the words are the mock's.
import { failureToast } from '../../v2/api.js';
import { outcomeLabel, reasonLines } from '../../v2/pages/triage-logic.js';
import { mid, plural } from '../ui.js';

const LOOK = ['diff', 'log', 'discard'];
const ASK = ['again', 'log', 'hold'];
const JOB = ['again', 'log', 'dismiss'];

// kind -> [group, icon, label, colour of the label, actions]
const KINDS = {
  'waits-for-you': ['bead', 'back', 'Waits for you', 'back', ASK],
  'handed-back': ['bead', 'back', 'Handed back', 'back', ASK],
  stuck: ['bead', 'fail', 'Stuck', 'stranded', ['release']],
  'project-error': ['project', 'projects', 'Project error', 'error', ['project']],
  'ready-to-merge': ['branch', 'merge', 'Ready to merge', '', ['merge', ...LOOK]],
  'look-closer': ['branch', 'merge', 'Look closer', 'warn', ['merge', ...LOOK]],
  'behind-main': ['branch', 'merge', 'Behind main', 'warn', ['copy', 'log', 'discard']],
  'checks-failed': ['branch', 'merge', 'Checks failed', 'fail', LOOK],
  'no-checks': ['branch', 'merge', 'Not checked', 'warn', LOOK],
  unfinished: ['branch', 'merge', 'Unfinished', 'warn', LOOK],
  failed: ['job', 'fail', 'Failed', 'fail', JOB],
  'timed-out': ['job', 'fail', 'Timed out', 'fail', JOB],
};

/** The same thing has the same key in the next answer. */
export function keyOf(item) {
  const group = KINDS[item.kind]?.[0] ?? 'other';
  const id = { branch: item.branch, bead: item.beadId, job: item.runId, other: item.branch ?? item.beadId ?? item.runId }[group];
  return [group, item.projectId, id].filter((x) => x != null).join(':');
}

/** What a message in the row was about: a new tip or a new run makes it old. */
export const versionOf = (item) => item.tipSha ?? item.runId ?? '';

/** The branch's name in an address: the server adds the prefix, and only the server. */
export const shortBranch = (branch) => branch.replace(/^scheduler\//, '');

export function sizeOf(shortstat) {
  const n = (re) => Number(re.exec(shortstat ?? '')?.[1] ?? 0);
  return { files: n(/(\d+) files? changed/), add: n(/(\d+) insertion/), del: n(/(\d+) deletion/) };
}

// The name comes from a repository, and the command is made to be pasted into a shell.
const quoted = (s) => (/^[\w./@-]+$/.test(s) ? s : `'${s.replaceAll("'", "'\\''")}'`);
export const rebaseCommand = (branch) => `git rebase main ${quoted(branch)}`;

function subOf(item, group, now) {
  const project = item.projectName ?? item.projectId;
  if (group === 'project') return item.error ?? 'Nothing starts here';
  if (group === 'job') {
    const where = [project, item.at && mid(item.at, now)].filter(Boolean).join(', ');
    const why = item.kind === 'timed-out'
      ? (item.timeoutMin ? `It ran for ${plural(item.timeoutMin, 'minute')}, its limit` : 'It ran longer than its limit')
      : item.exitCode == null ? 'It did not end well' : `It ended with code ${item.exitCode}`;
    return [where, why].filter(Boolean).join('. ');
  }
  const where = [item.beadId, project].filter(Boolean).join(' in ');
  if (group === 'branch') return `${where}. ${plural(sizeOf(item.shortstat).files, 'file')}`;
  if (group !== 'bead') return where;
  const next = item.kind === 'stuck' ? 'LaunchBox will not try it again'
    : item.capped ? 'LaunchBox stopped trying'
      : item.willRetry ? 'LaunchBox will try it again by itself' : 'LaunchBox waits for your answer';
  return `${where}. ${next}`;
}

function textOf(item) {
  switch (item.kind) {
    case 'unfinished': return 'The run stopped before it was done. LaunchBox saved the unfinished work on this branch.';
    case 'checks-failed': return 'The project’s own checks failed on this branch, so LaunchBox will not merge it.';
    case 'no-checks':
      if (item.gatesError) return 'LaunchBox could not read if the checks passed. It tries again by itself.';
      return item.gates === 'none'
        ? 'This project has no checks, so nothing shows that it works. Look at the changes, then merge it in a terminal.'
        : 'The run did not say if the checks passed. Look at the changes first.';
    case 'behind-main': return `main has ${plural(item.behind, 'newer commit')}. Update the branch in a terminal, then merge it here.`;
    case 'project-error': return 'LaunchBox starts nothing here until this is put right. It looks again every minute.';
    default: return null;
  }
}

/** One row. `checks` and `size` are null when it is not a branch. */
export function rowOf(item, now) {
  const [group, icon, label, cls, actions] = KINDS[item.kind] ?? ['other', 'fail', 'Needs you', 'warn', []];
  const branch = group === 'branch';
  return {
    key: keyOf(item), icon, label, cls, actions,
    title: group === 'project' ? `${item.title ?? item.projectId} has stopped`
      : item.title || item.tipSubject || item.beadId || item.branch || 'Something needs you',
    sub: subOf(item, group, now),
    text: textOf(item),
    said: branch ? item.handedBack?.reason ?? null : group === 'bead' ? item.reason ?? 'The run left no message.' : null,
    asks: actions === ASK,
    reasons: branch ? [...liveLines(item.live), ...(item.triage ? reasonLines(item.triage) : [])] : [],
    triage: branch && item.triage ? outcomeLabel(item.triage) : null,
    checks: !branch ? null
      : item.gates === 'passed' ? ['g-ok', 'check', 'Checks passed']
        : item.gates === 'failed' ? ['g-bad', 'x', 'Checks failed'] : ['g-warn', 'fail', 'Not checked'],
    size: branch ? sizeOf(item.shortstat) : null,
  };
}

/** Why a branch of LaunchBox itself needs a closer look (lib/live-check.js). */
function liveLines(live) {
  if (!live?.length) return [];
  const more = live.length > 3 ? ` and ${live.length - 3} more` : '';
  const what = live.some((p) => p.startsWith('public/')) ? 'the pages you see here' : 'what LaunchBox does';
  return [`This branch changes ${what}: ${live.slice(0, 3).join(', ')}${more}. It could mislead you, so read it. It is live only after you restart LaunchBox and approve it there.`];
}

/** The row to open when `gone` left the list: the one after it, or the one before. */
export function nextKey(before, gone, now) {
  const at = before.indexOf(gone);
  const left = (list) => list.find((k) => now.includes(k));
  return left(before.slice(at + 1)) ?? left(before.slice(0, Math.max(at, 0)).reverse()) ?? now[0] ?? null;
}

// ---- the changes ------------------------------------------------------------
/** [class, text] for each line. Inside a hunk "--- x" is a removed line, not a header. */
export function diffLines(patch) {
  const lines = String(patch ?? '').split('\n');
  if (lines.at(-1) === '') lines.pop();
  let hunk = false;
  return lines.map((line) => {
    if (line.startsWith('diff --git ')) hunk = false;
    if (line.startsWith('@@')) { hunk = true; return ['t', line]; }
    if (!hunk) return ['t', line];
    return [line[0] === '+' ? 'a' : line[0] === '-' ? 'd' : '', line];
  });
}

// ---- why it was not done ----------------------------------------------------
const NOT_DONE = { merge: 'Nothing was merged.', discard: 'Nothing was discarded.' };

const MERGE = {
  dirty: () => 'The project’s folder has unsaved changes, or it is not on main. Put that right, then merge again.',
  'not-ff': () => 'main moved since this branch was made. Update the branch in a terminal, then merge it here.',
  'sensitive-paths': (d) => `This branch changes files that run code on this Mac${d?.paths?.length ? `: ${d.paths.join(', ')}` : ''}. Read them, then merge it in a terminal.`,
  'leak-check': (d) => `The leak check stopped it${d?.error ? `: ${d.error.replace(/^leak-check refused \S+: /, '')}` : '.'}`,
  'ref-tampered': () => 'A run moved protected branches or tags in this project. Find out why, then activate the project again.',
  'guard-files': () => 'This branch changes LaunchBox’s own limits. Read it, then merge it in a terminal.',
};

const START = {
  paused: 'LaunchBox is paused. Resume it first.',
  'project-held': 'This project is on hold. Lift the hold first.',
  'project-not-active': 'This project is not active. Activate it first.',
  changed: 'This bead ran again since you saw it. Look at the new message first.',
  busy: 'The beads of this project cannot be read just now. Try again in a minute.',
  'not-ready': 'This bead is not ready: something blocks it, or it is closed.',
  running: 'A run still works on this bead.',
  'at-limit': 'This project already has as many runs as it may. Try again when one ends.',
  'scheduler-created': 'LaunchBox made this bead, so it may not start it. Make the bead again yourself.',
};

// The server's own reasons start small and end without a stop.
const sentence = (s) => (s ? `${s[0].toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}` : s);

/** The sentence for the row, or null while the banner says all there is to say. */
export function refusal(act, err) {
  const { code, data } = err;
  // The request may have arrived. "Nothing happened" would be a guess.
  if (code === 'unreachable') return 'LaunchBox did not answer, so it is not known if this was done. Look again before you repeat it.';
  if (code === 'token_invalid') return null;
  const not = NOT_DONE[act];
  if (not) {
    // v2's words for these two name its own Submit button.
    if (code === 'approval_denied') return `Touch ID was cancelled. ${not}`;
    if (code === 'approval_timeout') return `Touch ID got no answer. ${not}`;
    return `${not} ${(act === 'merge' && MERGE[code]?.(data)) || failureToast(err)}`;
  }
  const why = START[code] ?? sentence(failureToast(err));
  return data?.noted ? `Your answer is saved on the bead, but it did not start. ${why}` : why;
}
