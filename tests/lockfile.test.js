// claude-scheduler-3xc.13. The lockfile is what `npm ci` installs, so it is
// what the daemon runs: every package must come from the public registry (the
// global npmrc points at an internal mirror), and the transitive deps express
// pulls in must sit at or above the first release outside each advisory range.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));

// First fixed release per `npm audit` (2026-11-21): proxy-addr 1.1.0-2.0.7,
// body-parser 2.0.0-2.3.0, qs 2.2.5-6.16.0 are the vulnerable ranges.
const FLOORS = { 'proxy-addr': '2.0.8', 'body-parser': '2.4.0', qs: '6.16.1' };

const parse = (v) => v.split('-')[0].split('.').map(Number);
function atLeast(v, floor) {
  const a = parse(v); const b = parse(floor);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

test('atLeast compares numerically, not as strings', () => {
  assert.equal(atLeast('6.16.1', '6.16.1'), true);
  assert.equal(atLeast('6.16.0', '6.16.1'), false);
  assert.equal(atLeast('6.9.0', '6.16.1'), false);
  assert.equal(atLeast('10.0.0', '9.9.9'), true);
});

test('lockfile resolves only from the public registry and carries patched transitive deps', () => {
  const pkgs = Object.entries(lock.packages).filter(([k]) => k);
  const hosts = new Set(pkgs.filter(([, v]) => v.resolved).map(([, v]) => new URL(v.resolved).host));
  assert.deepEqual([...hosts], ['registry.npmjs.org']);

  for (const [name, floor] of Object.entries(FLOORS)) {
    const copies = pkgs.filter(([k]) => k === `node_modules/${name}` || k.endsWith(`/node_modules/${name}`));
    assert.ok(copies.length > 0, `${name} is in the lockfile`);
    for (const [k, v] of copies) assert.ok(atLeast(v.version, floor), `${k}@${v.version} is below ${floor}`);
  }
});
