// The repo states one licence (claude-scheduler-6b7.10, owner's choice D9:
// MIT). Third-party notices in NOTICE and LICENSES/ stay beside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');

test('the repo states one licence', () => {
  const licence = join(root, 'LICENSE');
  assert.ok(existsSync(licence), 'LICENSE exists');
  const text = readFileSync(licence, 'utf8');
  assert.ok(text.trim().length > 0, 'LICENSE is not empty');
  assert.match(text, /^MIT License/);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.private, true, 'still never published');
  assert.ok(existsSync(join(root, 'NOTICE')), 'NOTICE stays');
});
