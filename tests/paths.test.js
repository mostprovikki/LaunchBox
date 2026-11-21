import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpData } from './helpers.js';
import { homedir } from 'node:os';
import { dataDir, defaultDataDir, logsDir, dbPath, ensureDirs, hardenDataFiles, env, legacyDataDir, explicitDataDir } from '../lib/paths.js';

test('paths respect CS_DATA and ensureDirs creates logs dir', () => {
  const dir = tmpData();
  assert.equal(dataDir(), dir);
  assert.equal(logsDir(), join(dir, 'logs'));
  assert.equal(dbPath(), join(dir, 'launchbox.db'));
  ensureDirs();
  assert.ok(existsSync(join(dir, 'logs')));
});

test('env() prefers LB_ and falls back to CS_', () => {
  delete process.env.LB_PROBE; process.env.CS_PROBE = 'old';
  assert.equal(env('PROBE'), 'old');
  process.env.LB_PROBE = 'new';
  assert.equal(env('PROBE'), 'new');
  process.env.LB_PROBE = '';
  assert.equal(env('PROBE'), 'old', 'empty LB_ falls through');
  process.env.CS_PROBE = '';
  assert.equal(env('PROBE'), undefined, 'empty both = unset');
  delete process.env.LB_PROBE; delete process.env.CS_PROBE;
});

test('default data dir is ~/.launchbox; the legacy dir is named for migrate', () => {
  const saved = { LB: process.env.LB_DATA, CS: process.env.CS_DATA, HOME: process.env.LB_HOME };
  delete process.env.LB_DATA; delete process.env.CS_DATA; delete process.env.LB_HOME;
  try {
    assert.equal(dataDir(), join(homedir(), '.launchbox'));
    assert.equal(legacyDataDir(), join(homedir(), '.claude-scheduler'));
    assert.equal(explicitDataDir(), false);
    process.env.LB_HOME = '/nowhere';
    assert.equal(dataDir(), join('/nowhere', '.launchbox'));
    assert.equal(legacyDataDir(), join('/nowhere', '.claude-scheduler'));
  } finally {
    if (saved.LB !== undefined) process.env.LB_DATA = saved.LB;
    if (saved.CS !== undefined) process.env.CS_DATA = saved.CS;
    if (saved.HOME !== undefined) process.env.LB_HOME = saved.HOME; else delete process.env.LB_HOME;
  }
  process.env.LB_DATA = '/x/explicit';
  try { assert.equal(explicitDataDir(), true); } finally {
    if (saved.LB !== undefined) process.env.LB_DATA = saved.LB; else delete process.env.LB_DATA;
  }
});

// F1 recovery path: `LB_DATA=<old dir> npm start` must open the old install's
// scheduler.db, not a 0-byte or fresh launchbox.db beside it.
test('dbPath opens scheduler.db in a legacy-layout dir; launchbox.db otherwise', () => {
  const dir = tmpData();
  assert.equal(dbPath(), join(dir, 'launchbox.db'), 'empty dir: new name');
  writeFileSync(join(dir, 'scheduler.db'), 'old');
  assert.equal(dbPath(), join(dir, 'scheduler.db'), 'legacy only');
  writeFileSync(join(dir, 'launchbox.db'), '');
  assert.equal(dbPath(), join(dir, 'scheduler.db'), '0-byte stray launchbox.db is ignored');
  writeFileSync(join(dir, 'launchbox.db'), 'new');
  assert.equal(dbPath(), join(dir, 'launchbox.db'), 'a real launchbox.db wins');
});

test('defaultDataDir ignores LB_DATA/CS_DATA (migrate target)', () => {
  const saved = process.env.LB_HOME;
  process.env.LB_HOME = '/nowhere';
  process.env.LB_DATA = '/x/stray';
  try {
    assert.equal(dataDir(), '/x/stray');
    assert.equal(defaultDataDir(), join('/nowhere', '.launchbox'));
  } finally {
    delete process.env.LB_DATA;
    if (saved !== undefined) process.env.LB_HOME = saved; else delete process.env.LB_HOME;
  }
});

test('ensureDirs tightens an existing 0755 data dir to 0700', () => {
  const dir = tmpData();
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(dir, 0o755);
  ensureDirs();
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(logsDir()).mode & 0o777, 0o700);
});

test('hardenDataFiles makes the db 0600', () => {
  const dir = tmpData();
  ensureDirs();
  const db = dbPath();
  // Every file the daemon keeps there: the db, its WAL pair and the daemon log.
  const files = [db, `${db}-wal`, `${db}-shm`, join(dataDir(), 'daemon.log')];
  for (const f of files) { writeFileSync(f, 'x'); chmodSync(f, 0o644); }
  hardenDataFiles();
  for (const f of files) assert.equal(statSync(f).mode & 0o777, 0o600, f);
});
