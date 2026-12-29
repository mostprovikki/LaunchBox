// lib/live-check.js — nothing new goes live until the owner has read it (claude-scheduler-wuu).
//
// A bead may write LaunchBox's pages and server.js. Such a page can name one project and act on
// another, and server.js writes the words of the Touch ID prompt, so a changed one can lead the
// owner into an approval that is not what it says. Neither can be allowed to explain itself.
//
// start.mjs calls this BEFORE it loads anything a bead may edit. When a live file differs from the
// approved copy, the owner reads the change on a page this file writes, types a sentence that ends
// with the word at the end of that page (so it cannot be typed from habit), and then gives Touch ID.
// The daemon serves its pages from the approved copy in the data dir, which no run can write.
//
// Everything this file and start.mjs import is locked (lib/guard-files.js).
//
// Not covered: node_modules, and a program with the owner's own access.
import { spawnSync } from 'node:child_process';
import { createHash, randomInt } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GUARD_CODE, LIVE_DIRS, LIVE_FILES, approveGuards, guardStatus } from './guard-files.js';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const home = (dataDir) => join(dataDir, 'approved');
const filesDir = (dataDir) => join(home(dataDir), 'files');
export const reviewPath = (dataDir) => join(dataDir, 'approve-changes.html');
/** Where the daemon reads its pages. */
export const approvedPublicDir = (dataDir) => join(filesDir(dataDir), 'public');
/** The approved copy of one file, for a program that is started later than LaunchBox. */
export const approvedFile = (dataDir, rel) => join(filesDir(dataDir), rel);

/** Every file LaunchBox loads or shows, read once: what is hashed is what is shown and kept. */
export function readLive(root) {
  const out = new Map();
  const add = (rel) => {
    let st;
    try { st = lstatSync(join(root, rel)); } catch { return; }
    // A link would be hashed here and could point somewhere else a moment later.
    if (st.isSymbolicLink()) throw new Error(`${show(rel)} is a link; LaunchBox does not start with links among its own files`);
    if (st.isDirectory()) for (const name of readdirSync(join(root, rel)).sort()) add(`${rel}/${name}`);
    else if (st.isFile() && !rel.endsWith('/.DS_Store')) out.set(rel, readFileSync(join(root, rel)));
  };
  for (const rel of [...LIVE_DIRS, ...LIVE_FILES]) add(rel);
  return out;
}

const sums = (files) => Object.fromEntries([...files].map(([rel, data]) => [rel, sha256(data)]));
const same = (a, b) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

function readSeal(dataDir) {
  try {
    const seal = JSON.parse(readFileSync(join(home(dataDir), 'seal.json'), 'utf8'));
    return seal?.files && typeof seal.files === 'object' && typeof seal.approvedAt === 'string' ? seal : null;
  } catch { return null; }
}

const kindOf = (rel) => (rel.startsWith('public/') ? 'page' : GUARD_CODE.includes(rel) ? 'limit' : 'code');

/** What differs from the approved copy: `[{ rel, kind, how }]`, and null for `approvedAt` the first time. */
export function liveStatus({ root, dataDir, files = readLive(root) }) {
  const seal = readSeal(dataDir);
  const now = sums(files);
  const was = seal?.files ?? {};
  const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()
    .filter((rel) => was[rel] !== now[rel])
    .map((rel) => ({ rel, kind: kindOf(rel), how: !(rel in was) ? 'new' : !(rel in now) ? 'removed' : 'changed' }));
  return { ok: Boolean(seal) && changed.length === 0, approvedAt: seal?.approvedAt ?? null, changed, files };
}

function writeCopy(dataDir, files, approvedAt) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const next = mkdtempSync(join(dataDir, 'approved.next-'));
  for (const [rel, data] of files) {
    const to = join(next, 'files', rel);
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    writeFileSync(to, data, { mode: 0o600 });
  }
  writeFileSync(join(next, 'seal.json'), `${JSON.stringify({ approvedAt, files: sums(files) }, null, 1)}\n`, { mode: 0o600 });
  // A crash between the two leaves no approved copy, so the next start asks again.
  rmSync(home(dataDir), { recursive: true, force: true });
  renameSync(next, home(dataDir));
}

// The copy is what the browser gets, so it must still be what was approved.
function healCopy(dataDir, files, approvedAt) {
  let copy = null;
  try {
    copy = new Map([...files].map(([rel]) => [rel, readFileSync(join(filesDir(dataDir), rel))]));
    const extra = [...readLive(filesDir(dataDir)).keys()].some((rel) => !files.has(rel));
    if (!extra && same(sums(copy), sums(files))) return;
  } catch { /* a file is gone */ }
  writeCopy(dataDir, files, approvedAt);
}

// ---------------------------------------------------------------- what the owner reads

// Names and text come from a branch. A control or direction character could hide or turn
// words around, on the page and in the terminal, so it is written out.
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g;
const show = (s) => String(s).replace(HIDDEN, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const esc = (s) => show(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const KINDS = [
  ['page', 'Pages: what you see and click', (n) => plural(n, 'page file')],
  ['limit', 'Limits: what a bead may do', (n) => plural(n, 'file of its limits', 'files of its limits')],
  ['code', 'Code: what LaunchBox does', (n) => plural(n, 'code file')],
];
export const countWords = (changed) => KINDS
  .map(([kind, , words]) => [changed.filter((c) => c.kind === kind).length, words])
  .filter(([n]) => n > 0).map(([n, words]) => words(n)).join(', ');

const isText = (data) => !data || !data.subarray(0, 8192).includes(0);

// Not git: a .gitattributes or a git setting could make it leave a file out.
function diffText(dataDir, rel, data) {
  const old = join(filesDir(dataDir), rel);
  const args = ['-a', '-u', '-L', 'approved', '-L', 'now', existsSync(old) ? old : '/dev/null', data ? '-' : '/dev/null'];
  const r = spawnSync('/usr/bin/diff', args, { input: data ?? '', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0 && r.status !== 1) throw new Error(`could not compare ${show(rel)}: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

/** The page with every changed line. The word stands only at its end. */
export function reviewHtml({ dataDir, status, word }) {
  const first = status.approvedAt === null;
  const fileHtml = ({ rel, how }) => {
    const data = status.files.get(rel) ?? null;
    const head = `<summary><b>${esc(rel)}</b> ${how}</summary>`;
    if (first) return `<li>${esc(rel)}</li>`;
    let old = null;
    try { old = readFileSync(join(filesDir(dataDir), rel)); } catch { /* new */ }
    if (!isText(data) || !isText(old)) return `<details open>${head}<p>Not text (a font or a picture), ${data?.length ?? 0} bytes now.</p></details>`;
    const lines = diffText(dataDir, rel, data).split('\n').slice(2).map((l) => {
      const cls = l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : l[0] === '@' ? 'h' : '';
      return cls ? `<span class="${cls}">${esc(l)}</span>` : esc(l);
    });
    return `<details open>${head}<pre>${lines.join('\n')}</pre></details>`;
  };
  const parts = KINDS.map(([kind, title]) => {
    const list = status.changed.filter((c) => c.kind === kind);
    if (!list.length) return '';
    return `<h2>${title} <small>${list.length}</small></h2>${first ? `<ul>${list.map(fileHtml).join('')}</ul>` : list.map(fileHtml).join('')}`;
  }).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Changes that wait for you: LaunchBox</title><style>
:root{color-scheme:light dark}body{font:15px/1.5 system-ui;max-width:1100px;margin:0 auto;padding:32px 24px 80px}h1{margin:0 0 4px}h2{margin:36px 0 10px}small{opacity:.65;font-weight:400}
details{border:1px solid #8885;border-radius:8px;margin:8px 0;padding:8px 12px}summary{cursor:pointer}pre{font:12px/1.45 ui-monospace,monospace;white-space:pre-wrap;overflow-wrap:anywhere;margin:8px 0 0}
.a{background:#2da44e33}.d{background:#cf222e33}.h{opacity:.6}.end{margin-top:40px;padding:20px;border:2px solid;border-radius:8px}.end b{font-size:24px}</style>
<h1>${first ? 'LaunchBox was never approved here' : 'LaunchBox changed'}</h1>
<p>${first ? 'There is no approved copy to compare with, so these are all the files it runs.' : `Since you approved it on ${esc(new Date(status.approvedAt).toLocaleString('en-GB'))}: ${esc(countWords(status.changed))}. A line on red is gone, a line on green is new.`}</p>
<p><b>Look for:</b> a button that names one project and acts on another, words about Touch ID, an address outside this Mac, a request you did not press.</p>
${parts}
<div class="end">You are at the end. The words are <b>${esc(word)}</b></div></html>
`;
}

// ---------------------------------------------------------------- what the owner types

const WORDS = ('amber anchor apple arrow autumn badge bamboo basil beacon birch bottle bridge bronze button candle canyon carbon castle cedar '
  + 'cherry cinder clover cobalt copper coral cotton crater dragon ember engine falcon feather fennel forest garden ginger glacier granite '
  + 'hammer harbor hazel honey indigo island ivory jasmine jungle kettle ladder lantern lemon linen magnet maple marble meadow mirror '
  + 'nectar nickel oyster paper pebble pepper pillar planet pollen quartz ribbon river saddle saffron silver spruce summer sunset '
  + 'temple thunder timber tulip tunnel velvet violet walnut willow window winter').split(' ');
export const pickWord = () => `${WORDS[randomInt(WORDS.length)]} ${WORDS[randomInt(WORDS.length)]}`;

/** The sentence without its word. "UI" only when a page changed, so it says what was read. */
export function sentence(changed) {
  const ui = changed.some((c) => c.kind === 'page');
  const code = changed.some((c) => c.kind !== 'page');
  return `I have read the ${ui && code ? 'UI and code' : ui ? 'UI' : 'code'} edits`;
}

const plain = (s) => String(s ?? '').toLowerCase().replace(/[\s.]+/g, ' ').trim();
export const phraseMatches = (typed, changed, word) => plain(typed) === plain(`${sentence(changed)} ${word}`);

const TRIES = 3;
const LISTED = 12;

/**
 * Let the owner read, type and touch. Resolves true only after all three.
 * `ask(prompt)` reads one line, `approval` is lib/approval.js's, `out` prints, `openPage` shows the page.
 */
export async function askOwner({ root, dataDir, status, ask, approval, out, openPage = () => {}, word = pickWord() }) {
  const { changed, approvedAt } = status;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(reviewPath(dataDir), reviewHtml({ dataDir, status, word }), { mode: 0o600 });
  out('');
  out(approvedAt ? 'LaunchBox changed since you approved it. It has not started.' : 'LaunchBox was never approved here. It has not started.');
  out(`  ${countWords(changed)}`);
  if (approvedAt) {
    for (const c of changed.slice(0, LISTED)) out(`    ${c.how.padEnd(8)}${show(c.rel)}`);
    if (changed.length > LISTED) out(`    and ${changed.length - LISTED} more`);
  }
  out('');
  out(`1. Read the changes: ${pathToFileURL(reviewPath(dataDir)).href}`);
  out('2. That page ends with two words. Type this sentence with them at the end:');
  out(`   ${sentence(changed)} ...`);
  out('3. Give Touch ID.');
  out('');
  openPage(reviewPath(dataDir));
  try {
    for (let left = TRIES; left > 0; left -= 1) {
      const typed = await ask('> ');
      if (typed === null) return false;
      if (phraseMatches(typed, changed, word)) return await touchAndKeep({ root, dataDir, status, approval, out });
      out(left > 1 ? `That is not the sentence with the words from the end of the page. ${plural(left - 1, 'try', 'tries')} left.` : 'Not started.');
    }
    return false;
  } finally {
    rmSync(reviewPath(dataDir), { force: true }); // its word is spent
  }
}

async function touchAndKeep({ root, dataDir, status, approval, out }) {
  const { changed, files, approvedAt } = status;
  const can = approval.available();
  // Before install.sh there is no helper to ask with. Later its absence is a refusal.
  const noHelperYet = approvedAt === null && !can.ok && !can.degraded && !can.tampered;
  if (noHelperYet) out('Touch ID is not set up yet (./install.sh does it), so only the sentence was asked.');
  else {
    const r = await approval.request({ action: 'live.approve', detail: `start with the changes you read: ${countWords(changed)}` });
    if (!r.ok) {
      out(r.code === 'approval_denied' ? 'Touch ID was cancelled. Not started.' : `Touch ID did not approve it (${r.message ?? r.code}). Not started.`);
      return false;
    }
  }
  // The bytes that were shown are kept, not the ones on disk now. start.mjs compares them after.
  if (!same(sums(readLive(root)), sums(files))) {
    out('The files changed again while you were reading. Not started: start it again to see the rest.');
    return false;
  }
  writeCopy(dataDir, files, new Date().toISOString());
  approveGuards(guardStatus({ root, dataDir }).digest, { root, dataDir });
  return true;
}

/** Throws when the live files are not the approved ones. For after they were loaded. */
export function assertApproved({ root, dataDir }) {
  const s = liveStatus({ root, dataDir });
  if (!s.ok) throw new Error(`LaunchBox's files changed while it started (${s.changed.slice(0, 3).map((c) => show(c.rel)).join(', ')}); start it again`);
  healCopy(dataDir, s.files, s.approvedAt);
  // The limits are among these files. Without this a lost seal would stop every bead for good.
  const guards = guardStatus({ root, dataDir });
  if (!guards.ok) approveGuards(guards.digest, { root, dataDir });
}
