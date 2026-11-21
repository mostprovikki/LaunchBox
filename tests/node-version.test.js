// LaunchBox runs on Node 26 or later, and refuses anything older (owner,
// 2026-11-21). The live daemon had been running on Node 22 for weeks despite
// engines >=24, and under 22 the approval tests cancel instead of failing, so
// a wrong runtime read as a broken gate. Every entry point now says so plainly.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MIN_NODE_MAJOR, nodeVersionProblem } from '../lib/node-version.js';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('the minimum is Node 26', () => {
  assert.equal(MIN_NODE_MAJOR, 26);
});

test('nodeVersionProblem refuses anything below 26 and names the fix', () => {
  for (const v of ['22.23.4', '24.0.0', '25.9.9', 'garbage', '']) {
    const why = nodeVersionProblem(v);
    assert.ok(why, `${v} must be refused`);
    assert.match(why, /Node >= 26/);
    assert.match(why, /\.nvmrc/);
  }
  for (const v of ['26.0.0', '26.5.0', '30.1.2']) assert.equal(nodeVersionProblem(v), null, v);
});

test('this test run itself is on Node 26 or later', () => {
  // A red suite under an old node should say why, not cancel 53 tests.
  assert.equal(nodeVersionProblem(process.versions.node), null,
    `npm test ran on ${process.versions.node}; use Node >= 26 (nvm use)`);
});

test('the daemon checks the runtime before it touches anything', () => {
  const src = read('server.js');
  const body = src.slice(src.indexOf('export async function main() {'));
  const first = body.split('\n')[1].trim();
  assert.match(first, /^const nodeProblem = nodeVersionProblem\(\);/, 'first line of main()');
  assert.match(body.split('\n')[2], /if \(nodeProblem\) \{ console\.error\(nodeProblem\); process\.exit\(1\); \}/);
});

test('package metadata, .nvmrc, .npmrc and install.sh all pin Node 26', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(pkg.engines.node, '>=26');
  assert.equal(lock.packages[''].engines.node, '>=26');
  assert.equal(read('.nvmrc').trim(), '26');
  assert.match(read('.npmrc'), /^engine-strict=true$/m, 'npm install refuses an old node');
  assert.match(read('.npmrc'), /^registry=https:\/\/registry\.npmjs\.org\/$/m);
  assert.match(read('install.sh'), /process\.versions\.node\.split\('\.'\)\[0\] >= 26/);
});
