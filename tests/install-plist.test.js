// claude-scheduler-3xc.14. install.sh used to write the LaunchAgent plist with a
// heredoc, so a tool dir containing & or < produced invalid XML and the install
// failed. tools/write-plist.sh builds it with plutil instead. install.sh itself
// is never run here: it bootstraps launchd and would touch the live daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'tools', 'write-plist.sh');
const extract = (plist, key) => execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', plist], { encoding: 'utf8' }).trim();

test('a tool dir with & and < still yields a valid plist with the exact path', () => {
  // A gate that skips must fail: off macOS there is no plutil and no launchd.
  assert.equal(process.platform, 'darwin', 'this check needs macOS plutil');

  const base = tmpDir('cs-plist-');
  const toolDir = join(base, 'a&b<c "d"');
  const dataDir = join(base, 'data & <logs>');
  mkdirSync(toolDir, { recursive: true });
  const plist = join(base, 'com.launchbox.plist');

  execFileSync('zsh', [SCRIPT, plist, 'com.launchbox', '/opt/node & co/bin/node', toolDir, dataDir]);

  execFileSync('plutil', ['-lint', plist]);
  assert.equal(extract(plist, 'Label'), 'com.launchbox');
  assert.equal(extract(plist, 'ProgramArguments.0'), '/opt/node & co/bin/node');
  assert.equal(extract(plist, 'ProgramArguments.1'), `${toolDir}/start.mjs`);
  assert.equal(extract(plist, 'WorkingDirectory'), toolDir);
  assert.equal(extract(plist, 'StandardOutPath'), `${dataDir}/daemon.log`);
  assert.equal(extract(plist, 'StandardErrorPath'), `${dataDir}/daemon.log`);
  assert.equal(extract(plist, 'RunAtLoad'), 'true');
  assert.equal(extract(plist, 'KeepAlive'), 'true');
  assert.equal(extract(plist, 'Umask'), '63', 'owner-only files (claude-scheduler-3xc.8)');
});

test('install.sh writes the plist through write-plist.sh, not a heredoc', () => {
  const src = readFileSync(join(ROOT, 'install.sh'), 'utf8');
  assert.match(src, /tools\/write-plist\.sh" "\$PLIST" "\$LABEL" "\$NODE" "\$TOOL_DIR" "\$DATA"/);
  assert.doesNotMatch(src, /<plist version=/, 'no hand-written plist XML left in install.sh');
});
