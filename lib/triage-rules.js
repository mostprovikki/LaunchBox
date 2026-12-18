// lib/triage-rules.js — the ten fixed merge-triage rules. evaluateRules is pure;
// gatherSignals is the I/O half. Only a branch that passes all ten reaches a reviewer.
import { BranchError, parseBeadId, SENSITIVE_PATH_RE, SNAPSHOT_RE } from './branches.js';
import { latestBeadRun } from './inbox.js';
import { getRun, getJob } from './db.js';
import { isRefTampered } from './projects.js';

// Task 4's skill writes one evidence note per run whose FIRST line is
// `run: gates passed|gates failed|no gates — branch <name>`. That fixed form
// is deliberate: it is the only thing standing between "the agent says it is
// done" and a one-click fast-forward of main. Anything else — prose, an empty
// note, no bead at all — reads as `null`, which the page treats as unreviewed.
// The skill appends one `run: …` line per run via `bd update --append-notes`,
// so a bead accumulates one verdict line per run in chronological order. The
// LAST matching line — not the first non-empty line — is this bead's current
// verdict: a pass-then-fail bead must read as failed, not be judged forever
// by whatever its first run said.
export const GATES_VERDICT = { 'gates passed': 'passed', 'gates failed': 'failed', 'no gates': 'none' };
export const noteVerdict = (notes) => {
  const lines = (notes ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  let latest = null;
  let gates = null;
  for (const line of lines) {
    const m = /^run:\s*(gates passed|gates failed|no gates)/i.exec(line);
    if (m) { latest = line; gates = GATES_VERDICT[m[1].toLowerCase()]; }
  }
  // `first` is the field name callers (review.js, tests) use; it now holds
  // the latest matched verdict line, falling back to the note's first
  // non-empty line when nothing matched at all (prose, no verdict line yet).
  return { first: latest ?? (lines[0] ?? null), gates };
};

// Only what the closing run itself wrote: notes past the length they had at launch.
export function verdictSince(notes, notesLen) {
  if (typeof notes !== 'string') return null;
  if (!Number.isInteger(notesLen) || notesLen < 0) return null;
  if (notes.length < notesLen) return null;
  return noteVerdict(notes.slice(notesLen)).gates;
}

export const TEST_PATH_RE = /(^|\/)(tests?|__tests__|specs?|e2e|fixtures)\/|\.(test|spec)\.[^/]+$|(^|\/)(package-lock\.json|npm-shrinkwrap\.json|\.nvmrc|\.node-version|\.mocharc[^/]*|\.c8rc[^/]*|\.nycrc[^/]*|(jest|vitest|playwright|eslint)\.config\.[^/]+|\.eslintrc[^/]*|tsconfig[^/]*\.json)$/i;
export const GATE_CONFIG_RE = /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|\.nvmrc|\.node-version|\.mocharc[^/]*|\.c8rc[^/]*|\.nycrc[^/]*|(jest|vitest|playwright|eslint)\.config\.[^/]+|\.eslintrc[^/]*|tsconfig[^/]*\.json)$/i;
// Rule 5: agent instruction files, and the files that switch the leak check off (gitleaks reads
// its ignore list and config from the checkout of the branch being checked).
export const PROTECTED_FILE_RE = /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md|CLAUDE\.local\.md|\.gitleaksignore|\.gitleaks\.toml|gitleaks\.toml)$|(^|\/)\.agents\//i;
export const AGENT_FILE_RE = PROTECTED_FILE_RE;

// An always-review pattern against a repo path, like a .gitignore, erring toward matching more.
// No `/` in the pattern: matches a file or folder of that name at any depth (each path segment is tried).
// With `/`: matched from the repo root against the path and each ancestor folder, so a match covers
// everything under it. `**/` is zero or more folders, any other `**` any run of characters, `*` a run
// without `/`, `?` one character that is not `/`. Letter case is ignored. The pattern is the owner's
// text: every character that is not a wildcard is matched literally.
export function matchesAlways(path, pattern) {
  const p = String(pattern ?? '').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase();
  const f = String(path ?? '').toLowerCase();
  if (p === '') return false;
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (p.startsWith('**/', i)) { re += '(?:.*/)?'; i += 2; } else if (c === '*' && p[i + 1] === '*') { re += '.*'; i++; } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[\\^$.*+?()[\]{}|\/-]/g, '\\$&');
  }
  const rx = new RegExp(`^${re}$`, 's');
  const segs = f.split('/');
  if (!p.includes('/')) return segs.some((seg) => rx.test(seg));
  for (let k = 1; k <= segs.length; k++) if (rx.test(segs.slice(0, k).join('/'))) return true;
  return false;
}

// True when the diff text has an added line carrying a gitleaks:allow marker. The only `+++ ` lines
// that are not content are the file headers, which follow a `--- ` line.
export function addsLeakAllow(diffText) {
  const lines = String(diffText ?? '').split('\n');
  return lines.some((l, i) => l.startsWith('+') && !(l.startsWith('+++ ') && i > 0 && lines[i - 1].startsWith('--- ')) && /gitleaks:allow/i.test(l));
}

export const DEFAULT_CAPS = { maxFiles: 15, maxLines: 300 };
export const MAX_DIFF_BYTES = 64 * 1024;
export const SHADOW_NEEDED = 10;
export const MERGE_RETRY_MS = 2 * 3600e3;

export const RULES = [
  { n: 1, id: 'switch' }, { n: 2, id: 'gates' }, { n: 3, id: 'not-wip' }, { n: 4, id: 'fast-forward' },
  { n: 5, id: 'sensitive' }, { n: 6, id: 'tests-and-gates' }, { n: 7, id: 'always-review' },
  { n: 8, id: 'refs-and-leak' }, { n: 9, id: 'size' }, { n: 10, id: 'closed-while-on' },
];

// The gate command's own tracked files, plus those of the npm script it runs.
export function gateFiles(gates, { tracked, packageJson } = {}) {
  if (!gates || !(tracked instanceof Set)) return [];
  const found = new Set();
  const tokens = (s) => String(s).split(/\s+|&&|;|\|/).filter(Boolean).map((t) => t.replace(/^(['"])(.*)\1$/, '$2').replace(/^\.\//, ''));
  const scan = (s) => { for (const t of tokens(s)) if (tracked.has(t)) found.add(t); };
  scan(gates);
  const scripts = packageJson && typeof packageJson.scripts === 'object' && packageJson.scripts ? packageJson.scripts : {};
  const names = new Set();
  for (const part of String(gates).split(/&&|;|\|/)) {
    const t = part.trim().split(/\s+/);
    if (t[0] !== 'npm') continue;
    if (t[1] === 'test' || t[1] === 't') names.add('test');
    else if ((t[1] === 'run' || t[1] === 'run-script') && t[2]) names.add(t[2]);
  }
  for (const name of names) {
    for (const key of [`pre${name}`, name, `post${name}`]) if (typeof scripts[key] === 'string') scan(scripts[key]);
  }
  if (/^\s*make\b/.test(String(gates)) && tracked.has('Makefile')) found.add('Makefile');
  return [...found];
}

const named = (paths) => {
  const shown = paths.slice(0, 5).join(', ');
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
};

export function evaluateRules(signals, settings = {}) {
  const s = signals;
  const unreadable = !Array.isArray(s.changed) || !Array.isArray(s.numstat);
  const UNREAD = 'the diff could not be read';
  const changed = Array.isArray(s.changed) ? s.changed : [];
  const rows = Array.isArray(s.numstat) ? s.numstat : [];
  const gateSet = new Set(s.gateFiles ?? []);
  const checks = [];
  const add = (ok, reason) => checks.push({ ok: Boolean(ok), reason: ok ? null : reason });

  add(s.mode === 'shadow' || s.mode === 'live', `triage mode is ${s.mode ?? 'unset'}`);

  const v = s.verdict ?? null;
  const gatesOk = s.gatesDeclared ? v === 'passed' : (v === 'passed' || v === 'none');
  add(gatesOk, v === null ? 'the closing run wrote no gates verdict'
    : (v === 'none' && s.gatesDeclared ? 'gates are declared but the run reported "no gates"' : `the closing run reported gates ${v}`));

  add(!SNAPSHOT_RE.test(s.tipSubject ?? ''), 'the tip is a wip snapshot, not finished work');
  add(s.behind === 0, `the branch is ${s.behind} commit(s) behind the default branch`);

  const sens = [...new Set([...(s.sensitive ?? []), ...changed.filter((p) => SENSITIVE_PATH_RE.test(p) || PROTECTED_FILE_RE.test(p))])];
  add(!unreadable && sens.length === 0, unreadable ? UNREAD : `sensitive paths: ${named(sens)}`);

  const bad6 = [];
  for (const r of rows) {
    const isGate = GATE_CONFIG_RE.test(r.path) || gateSet.has(r.path);
    if (isGate) bad6.push(r.path);
    else if (TEST_PATH_RE.test(r.path) && !(r.added > 0 && r.deleted === 0 && !r.binary)) bad6.push(r.path);
  }
  add(!unreadable && bad6.length === 0, unreadable ? UNREAD : `changes tests or gate configuration: ${named(bad6)}`);

  const globs = Array.isArray(settings.alwaysReview) ? settings.alwaysReview : [];
  const hit7 = changed.filter((p) => globs.some((g) => matchesAlways(p, g)));
  add(!unreadable && hit7.length === 0, unreadable ? UNREAD : `matches an always-review pattern: ${named(hit7)}`);

  const leak = s.leak ?? { ok: false, reason: 'no leak check' };
  add(!s.refTampered && s.leakAllow === false && leak.ok === true,
    s.refTampered ? 'the project refs were tampered with'
      : typeof s.leakAllow !== 'boolean' ? UNREAD
        : s.leakAllow ? 'the diff adds a gitleaks:allow marker'
          : `leak check refused: ${leak.reason ?? 'no reason given'}`);

  const maxFiles = settings.maxFiles ?? DEFAULT_CAPS.maxFiles;
  const maxLines = settings.maxLines ?? DEFAULT_CAPS.maxLines;
  const lines = rows.reduce((n, r) => n + (r.added || 0) + (r.deleted || 0), 0);
  const binaries = rows.filter((r) => r.binary).map((r) => r.path);
  const bytesOk = Number.isFinite(s.diffBytes);
  const why9 = [];
  if (rows.length > maxFiles) why9.push(`${rows.length} files (cap ${maxFiles})`);
  if (lines > maxLines) why9.push(`${lines} lines (cap ${maxLines})`);
  if (binaries.length) why9.push(`binary: ${named(binaries)}`);
  if (bytesOk && s.diffBytes > MAX_DIFF_BYTES) why9.push(`${s.diffBytes} bytes of diff (cap ${MAX_DIFF_BYTES})`);
  if (!bytesOk) why9.push(UNREAD);
  add(!unreadable && why9.length === 0, unreadable ? UNREAD : `too big: ${why9.join('; ')}`);

  const run = s.run;
  const ok10 = Boolean(run) && run.beadOutcome === 'closed' && Boolean(s.onSince)
    && run.finishedAt >= s.onSince && typeof run.endTip === 'string' && run.endTip !== '' && run.endTip === s.tipSha;
  add(ok10, !run ? 'no run of this bead' : run.beadOutcome !== 'closed' ? `the latest run ended ${run.beadOutcome ?? 'without closing the bead'}`
    : !s.onSince || !(run.finishedAt >= s.onSince) ? 'the run finished before triage was switched on'
      : 'the tip moved after the closing run');

  const results = checks.map((c, i) => ({ n: i + 1, id: RULES[i].id, ok: c.ok, reason: c.reason }));
  return {
    pass: results.every((r) => r.ok),
    eligible: results[0].ok && results[9].ok,
    capQuick: !s.gatesDeclared,
    results,
  };
}

export async function gatherSignals({ db, project, branch, beads, branches, settings, hooksDir }) {
  const beadId = parseBeadId(branch);
  const row = (await branches.list(project.path)).find((r) => r.branch === branch);
  if (!row) throw new BranchError('no branch ' + branch, { code: 'unknown-branch' });
  const tipSha = await branches.tipOf(project.path, branch);
  const numstat = await branches.numstat(project.path, branch);
  const diff = await branches.diffText(project.path, branch);
  const sensitive = await branches.sensitivePaths(project.path, branch);

  let packageJson = null;
  try { packageJson = JSON.parse(await branches.fileAt(project.path, 'package.json')); } catch { packageJson = null; }
  const gatesCmd = project.config?.gates ?? null;
  const gFiles = gateFiles(gatesCmd, { tracked: await branches.filesAt(project.path), packageJson });

  let notes = null;
  if (beadId) {
    try { notes = (await beads.get(project, beadId))?.notes ?? null; } catch { notes = null; }
  }
  const run = beadId ? latestBeadRun(db, project.id, beadId) : null;
  const runRow = run ? getRun(db, run.runId) : null;
  const endTip = runRow?.meta?.endTip ?? null;
  const notesLen = runRow ? getJob(db, runRow.jobId)?.params?._beadSpec?.notesLen : undefined;

  let leak;
  try { leak = await branches.checkLeak(project.path, branch, { hooksDir }); }
  catch (err) { leak = { ok: false, reason: 'the leak check could not run: ' + err.message }; }

  const signals = {
    mode: settings.mode,
    gatesDeclared: Boolean(gatesCmd),
    verdict: verdictSince(notes, notesLen),
    tipSha,
    tipSubject: row.tipSubject,
    behind: row.behind,
    sensitive,
    changed: numstat.map((r) => r.path),
    gateFiles: gFiles,
    refTampered: isRefTampered(db, project.id),
    leak,
    leakAllow: addsLeakAllow(diff),
    numstat,
    diffBytes: Buffer.byteLength(diff),
    run: run ? { beadOutcome: run.beadOutcome, finishedAt: run.finishedAt, endTip } : null,
    onSince: settings.onSince,
  };
  if (await branches.tipOf(project.path, branch) !== tipSha) {
    throw new BranchError('the branch moved while it was being read', { code: 'moved' });
  }
  return { signals, tipSha, beadId, beadRunId: run?.runId ?? null, diff, notes };
}
