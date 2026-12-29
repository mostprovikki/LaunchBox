#!/usr/bin/env node
// How LaunchBox starts (npm start, install.sh). Checks its own files against what the owner
// approved, and only then loads server.js: see lib/live-check.js.
//   node start.mjs            check, ask when something changed, start
//   node start.mjs approve    check and ask, for a LaunchBox that starts without a terminal
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createApproval } from './lib/approval.js';
import { approvedFile, approvedPublicDir, askOwner, assertApproved, liveStatus } from './lib/live-check.js';
import { nodeVersionProblem } from './lib/node-version.js';
import { dataDir as currentDataDir, env, explicitDataDir, legacyDataDir } from './lib/paths.js';
import { legacyInstallBlocks } from './lib/startup-guard.js';

const root = fileURLToPath(new URL('.', import.meta.url));
const dataDir = currentDataDir();
const onlyApprove = process.argv[2] === 'approve';
const WAIT_MS = 5_000;

const stop = (why) => { if (why) console.error(why); process.exit(1); };
const problem = nodeVersionProblem() ?? legacyInstallBlocks({ legacy: legacyDataDir(), current: dataDir, explicit: explicitDataDir() });
if (problem) stop(problem);

/** One typed line, or null when the terminal is closed or Ctrl-C is pressed. */
function ask(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    rl.on('SIGINT', () => rl.close());
    rl.on('close', () => resolve(null));
    rl.question(prompt, (line) => { resolve(line); rl.close(); });
  });
}

const run = (cmd, args) => spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
const mac = process.platform === 'darwin' && !env('NO_OPEN');

let status = liveStatus({ root, dataDir });
if (!status.ok && (onlyApprove || process.stdin.isTTY)) {
  if (!process.stdin.isTTY) stop('Run this in a terminal: you type the approval there.');
  const approval = createApproval({ helperPath: join(dataDir, 'bin', 'LaunchBox'), timeoutMs: Number(env('APPROVAL_TIMEOUT_MS')) || undefined });
  const yes = await askOwner({ root, dataDir, status, ask, approval, out: (s) => console.log(s), openPage: (p) => { if (mac) run('/usr/bin/open', [p]); } });
  if (!yes) stop();
  console.log('Approved.');
} else if (!status.ok) {
  // Started by launchd or nohup: nobody can type here. Wait, rather than exit and be started again.
  console.error(`LaunchBox changed since you approved it, so it waits. In a terminal:  node ${join(root, 'start.mjs')} approve`);
  if (mac) run('/usr/bin/osascript', ['-e', 'display notification "It changed since you approved it. Run: node start.mjs approve" with title "LaunchBox has not started"']);
  while (!status.ok) {
    await new Promise((r) => { setTimeout(r, WAIT_MS); });
    status = liveStatus({ root, dataDir });
  }
}
if (onlyApprove) {
  console.log('LaunchBox may start with the files that are here now.');
  process.exit(0);
}

const { main } = await import('./server.js');
// After the load: what was loaded is what was approved, or it does not start.
try { assertApproved({ root, dataDir }); } catch (err) { stop(err.message); }
await main({
  publicDir: approvedPublicDir(dataDir),
  dashboardFile: approvedFile(dataDir, 'claude-sessions-dashboard/claude-sessions'),
});
