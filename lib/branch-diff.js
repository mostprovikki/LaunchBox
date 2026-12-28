// lib/branch-diff.js — what one scheduler branch changes, for a person to read before merging.
// Reads only. The branch and the repo's config are not trusted: nothing they name is run (no
// hooks, external diff or textconv), and git is killed once the answer is as big as it may get.
import { spawn } from 'node:child_process';
import { BranchError, NO_HOOKS } from './branches.js';

export const MAX_PATCH_BYTES = 200 * 1024;
export const MAX_PATCH_LINES = 3000;
const MAX_FILES_BYTES = 200 * 1024;

const DIFF = [...NO_HOOKS, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--submodule=short'];
const NEWLINE = 10;

// Git's stdout up to maxBytes and maxLines. `over` says there was more.
function readCapped(cwd, args, { maxBytes, maxLines = Infinity, spawnFn, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawnFn('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let bytes = 0;
    let lines = 0;
    let over = false;
    let timedOut = false;
    let stderr = '';
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (over) return;
      chunks.push(chunk);
      bytes += chunk.length;
      for (const b of chunk) if (b === NEWLINE) lines += 1;
      if (bytes > maxBytes || lines > maxLines) { over = true; child.kill('SIGKILL'); }
    });
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new BranchError(`could not run git: ${err.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (over) return resolve({ out: Buffer.concat(chunks), over });
      if (timedOut) return reject(new BranchError('git took too long to read the branch', { code: 'timeout' }));
      if (code !== 0) return reject(new BranchError(`could not diff branch: ${stderr.trim() || `git exited ${code}`}`, { stderr }));
      resolve({ out: Buffer.concat(chunks), over });
    });
  });
}

// The start of buf that is inside both limits. It ends on a whole line, unless that would drop
// more than half of it (one very long line); then it ends on a whole UTF-8 character.
function clip(buf, maxBytes, maxLines) {
  let out = buf;
  if (out.length > maxBytes) {
    let end = out.lastIndexOf(NEWLINE, maxBytes - 1) + 1;
    if (end < maxBytes / 2) {
      end = maxBytes;
      while (end > 0 && (out[end] & 0xc0) === 0x80) end -= 1;
    }
    out = out.subarray(0, end);
  }
  let at = -1;
  for (let n = 0; n < maxLines; n += 1) {
    at = out.indexOf(NEWLINE, at + 1);
    if (at === -1) return out;
  }
  return out.subarray(0, at + 1);
}

function parseNumstat(text) {
  return text.split('\0').slice(0, -1).map((rec) => {
    const [add, del, ...path] = rec.split('\t');
    const binary = add === '-';
    return { path: path.join('\t'), add: binary ? 0 : Number(add), del: binary ? 0 : Number(del), binary };
  });
}

/** `branches` is the branches engine; `branch` is the full name (scheduler/...). */
export async function branchDiff(branches, repoPath, branch, { spawnFn = spawn, timeoutMs = 20_000 } = {}) {
  // The snapshot lists scheduler/* only, so any other name is unknown here. Git is then given
  // shas, never a name: both reads see the same commits, and no name can be an option.
  const { baseSha, refs } = await branches.refSnapshot(repoPath);
  const ref = `refs/heads/${branch}`;
  if (!Object.hasOwn(refs, ref)) throw new BranchError(`no branch ${branch}`, { code: 'unknown-branch' });
  const range = `${baseSha}...${refs[ref]}`;
  const opts = { spawnFn, timeoutMs };
  const [stat, diff] = await Promise.all([
    readCapped(repoPath, [...DIFF, '--numstat', '-z', range, '--'], { ...opts, maxBytes: MAX_FILES_BYTES }),
    readCapped(repoPath, [...DIFF, '--patch', range, '--'], { ...opts, maxBytes: MAX_PATCH_BYTES, maxLines: MAX_PATCH_LINES }),
  ]);
  let patch = clip(diff.out, MAX_PATCH_BYTES, MAX_PATCH_LINES).toString('utf8');
  // Bytes that are not UTF-8 become a longer replacement character, so measure what is sent.
  const sent = Buffer.from(patch);
  const grew = sent.length > MAX_PATCH_BYTES;
  if (grew) patch = clip(sent, MAX_PATCH_BYTES, MAX_PATCH_LINES).toString('utf8');
  return { files: parseNumstat(stat.out.toString('utf8')), patch, truncated: stat.over || diff.over || grew };
}
