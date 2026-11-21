// The one place that says which Node LaunchBox runs on (owner, 2026-11-21:
// Node 26 or later, never older). server.js refuses to start below it,
// install.sh refuses to install, .npmrc engine-strict refuses `npm install`,
// and tests/node-version.test.js fails the suite.
export const MIN_NODE_MAJOR = 26;

/** null when `version` is supported, else the sentence to print before exiting. */
export function nodeVersionProblem(version = process.versions.node) {
  const major = Number.parseInt(String(version).split('.')[0], 10);
  if (Number.isInteger(major) && major >= MIN_NODE_MAJOR) return null;
  return `LaunchBox needs Node >= ${MIN_NODE_MAJOR}; this is ${version || 'unknown'} (${process.execPath}). `
    + `Run \`nvm use\` in the repo (it reads .nvmrc) or put Node ${MIN_NODE_MAJOR}+ first on PATH.`;
}
