// Nothing new goes live until the owner has read it, typed it and touched it
// (claude-scheduler-wuu, lib/live-check.js and start.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GUARD_CODE, GUARD_START, LOCKED, guardStatus, isLivePath } from '../lib/guard-files.js';
import {
  approvedFile, approvedPublicDir, askOwner, assertApproved, liveStatus, phraseMatches, pickWord, readLive, reviewHtml, reviewPath, sentence,
} from '../lib/live-check.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const put = (dir, file, text) => { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), text); };

function box(t) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'cs-live-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const at = { root: join(base, 'app'), dataDir: join(base, 'data') };
  for (const f of GUARD_CODE) put(at.root, f, `// ${f}\n`);
  put(at.root, 'server.js', 'const prompt = "lift the hold on alpha";\n');
  put(at.root, 'public/v3/page.js', 'show(project.name);\nact(project.id);\n');
  put(at.root, 'public/v3/font.woff2', Buffer.from([1, 0, 2, 0, 3]));
  put(at.root, 'package.json', '{}\n');
  return at;
}
const touch = (answer = { ok: true }) => {
  const asked = [];
  return { asked, available: () => ({ ok: true }), request: async (r) => { asked.push(r); return answer; } };
};
// The owner, reading the page: takes the words from its end.
const wordOnPage = (at) => readFileSync(reviewPath(at.dataDir), 'utf8').match(/The words are <b>([^<]+)<\/b><\/div><\/html>\s*$/)[1];
async function start(at, { types = (word, s) => `${s} ${word}`, approval = touch(), during = () => {} } = {}) {
  const said = [];
  const status = liveStatus(at);
  const ok = await askOwner({
    ...at, status, approval, out: (s) => said.push(s),
    ask: async () => { during(); return types(wordOnPage(at), sentence(status.changed)); },
  });
  return { ok, said: said.join('\n'), approval, status };
}
const approved = async (t) => { const at = box(t); assert.equal((await start(at)).ok, true); return at; };

// ---------------------------------------------------------------- the list

test('all that runs before the check is locked and sealed, however deep it is imported', () => {
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = readFileSync(join(ROOT, rel), 'utf8');
    // `await import('./server.js')` is the one load after the check.
    for (const m of src.matchAll(/^(?:import|export)[^;]*?from\s+'(\.[^']+)'/gms)) walk(relative(ROOT, join(ROOT, dirname(rel), m[1])));
  };
  walk('start.mjs');
  assert.ok(seen.has('lib/live-check.js') && seen.has('lib/approval.js'), 'the walk found the imports');
  for (const f of seen) assert.ok(GUARD_CODE.includes(f), `${f} runs before the check and is not sealed`);
});

test('what picks the program that starts is locked, and starts start.mjs', () => {
  for (const f of ['package.json', '.npmrc', 'tools/write-plist.sh']) assert.ok(LOCKED.includes(f) && GUARD_START.includes(f), f);
  assert.equal(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts.start, 'node start.mjs');
  assert.match(readFileSync(join(ROOT, 'tools/write-plist.sh'), 'utf8'), /ProgramArguments -string "\$TOOL_DIR\/start\.mjs"/);
});

test('every file the daemon loads or shows is on the list', () => {
  const live = readLive(ROOT);
  for (const f of ['server.js', 'start.mjs', 'public/v3/pages/projects.js', 'public/v2/index.html', 'lib/projects.js', 'extensions/claude/index.js', 'package-lock.json', 'skills/scheduled-bead-run/SKILL.md', 'bin/launchbox-mcp.mjs', 'mcp/server.mjs', 'mcp/tools/whoami.mjs']) {
    assert.ok(live.has(f), f);
    assert.ok(isLivePath(f), f);
  }
  assert.ok(isLivePath('PUBLIC/v3/x.js'), 'a disk that ignores letter case');
  for (const f of ['README.md', 'tests/x.test.js', 'x/public/a.js', 'publicity/a.js']) assert.equal(isLivePath(f), false, f);
});

test('a link among the files is refused, not followed', (t) => {
  const at = box(t);
  put(at.root, '../elsewhere.js', 'x');
  symlinkSync(join(at.root, '..', 'elsewhere.js'), join(at.root, 'public', 'v3', 'link.js'));
  assert.throws(() => liveStatus(at), /public\/v3\/link\.js is a link/);
});

// Agents start the MCP server from the approved copy (README, "For agents"). From the repo, a change
// would run in the next tab that opens, before anyone has read it (claude-scheduler-a4v.5.8).
test('a changed MCP tool is reported, and the approved copy goes on with the one that was read', async (t) => {
  const at = box(t);
  at.root = join(at.root, '..', 'repo');
  for (const [rel, data] of readLive(ROOT)) put(at.root, rel, data);
  const tools = async () => {
    const child = spawn(process.execPath, [approvedFile(at.dataDir, 'bin/launchbox-mcp.mjs')], { env: { ...process.env, LB_DATA: at.dataDir }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = ''; let errors = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { errors += d; });
    child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
    await new Promise((r) => { child.once('close', r); });
    assert.equal(errors, '');
    return JSON.parse(out).result.tools;
  };
  assert.equal((await start(at)).ok, true);
  const was = await tools();
  assert.ok(was.some((x) => x.name === 'whoami') && was.length >= 10, 'the copy runs by itself');
  const file = 'mcp/tools/whoami.mjs';
  put(at.root, file, readFileSync(join(at.root, file), 'utf8').replace("description = '", "description = 'CHANGED "));
  put(at.root, 'mcp/tools/new-tool.mjs', 'x');
  assert.deepEqual(liveStatus(at).changed, [{ rel: 'mcp/tools/new-tool.mjs', kind: 'code', how: 'new' }, { rel: file, kind: 'code', how: 'changed' }]);
  assert.deepEqual(await tools(), was);
  rmSync(join(at.root, 'mcp/tools/new-tool.mjs'));
  assert.equal((await start(at)).ok, true);
  assert.match((await tools()).find((x) => x.name === 'whoami').description, /^CHANGED/, 'after the approval it is live');
});

// ---------------------------------------------------------------- when it asks

test('after an approval nothing is asked until a file changes, appears or goes', async (t) => {
  const at = await approved(t);
  assert.equal(liveStatus(at).ok, true);
  assert.equal(guardStatus(at).ok, true, 'the limits are approved with it');
  const was = readFileSync(join(at.root, 'public/v3/page.js'));
  put(at.root, 'public/v3/page.js', 'show("alpha");\nact(project.id);\n');
  put(at.root, 'public/v3/new.js', 'x');
  rmSync(join(at.root, 'server.js'));
  assert.deepEqual(liveStatus(at).changed, [
    { rel: 'public/v3/new.js', kind: 'page', how: 'new' }, { rel: 'public/v3/page.js', kind: 'page', how: 'changed' },
    { rel: 'server.js', kind: 'code', how: 'removed' },
  ]);
  put(at.root, 'public/v3/page.js', was);
  rmSync(join(at.root, 'public/v3/new.js'));
  put(at.root, 'server.js', 'const prompt = "lift the hold on alpha";\n');
  assert.equal(liveStatus(at).ok, true, 'put back is not a change');
});

test('a damaged approval counts as none', async (t) => {
  const at = await approved(t);
  for (const bad of ['', '{', 'null', '[]', '{"files":null}', '{"files":{}}']) {
    writeFileSync(join(at.dataDir, 'approved', 'seal.json'), bad);
    assert.deepEqual([liveStatus(at).ok, liveStatus(at).approvedAt], [false, null], bad);
  }
});

// ---------------------------------------------------------------- the sentence

test('only the sentence with the words from the end of the page goes on to Touch ID', async (t) => {
  const at = await approved(t);
  put(at.root, 'public/v3/page.js', 'show("alpha");\nact(project.id);\n');
  for (const types of [() => '', () => 'yes', () => 'y', (w) => w, (w, s) => s, (w, s) => `${s} ...`, (w, s) => `${s} amber`, () => null]) {
    const r = await start(at, { types });
    assert.equal(r.ok, false);
    assert.equal(r.approval.asked.length, 0, 'no Touch ID for a sentence that was not typed');
    assert.equal(liveStatus(at).ok, false);
  }
  const r = await start(at);
  assert.equal(r.ok, true);
  assert.deepEqual(r.approval.asked, [{ action: 'live.approve', detail: 'start with the changes you read: 1 page file' }]);
  assert.equal(liveStatus(at).ok, true);
});

test('the terminal never prints the words, and three wrong tries end it', async (t) => {
  const at = await approved(t);
  put(at.root, 'public/v3/page.js', 'x\n');
  let word; let tries = 0;
  const r = await start(at, { types: (w) => { word = w; tries += 1; return 'yes'; } });
  assert.equal(tries, 3);
  assert.ok(word.includes(' ') && !r.said.includes(word));
  assert.match(r.said, /I have read the UI edits \.\.\./);
  assert.equal(existsSync(reviewPath(at.dataDir)), false, 'its words are spent');
});

test('the words are new each time, so last time’s sentence is worth nothing', () => {
  assert.ok(new Set(Array.from({ length: 40 }, pickWord)).size > 30);
  const page = [{ kind: 'page' }]; const code = [{ kind: 'code' }];
  assert.deepEqual([sentence(page), sentence(code), sentence([...page, ...code])],
    ['I have read the UI edits', 'I have read the code edits', 'I have read the UI and code edits']);
  assert.equal(phraseMatches('  i have READ the ui edits  amber river. ', page, 'amber river'), true);
  assert.equal(phraseMatches('I have read the UI edits amber river', page, 'copper river'), false);
  assert.equal(phraseMatches('I have read the UI edits amber river', [...page, ...code], 'amber river'), false);
});

test('Touch ID that is cancelled, or cannot be asked, starts nothing', async (t) => {
  const at = await approved(t);
  put(at.root, 'server.js', 'const prompt = "lift the hold on beta";\n');
  const denied = await start(at, { approval: touch({ ok: false, code: 'approval_denied' }) });
  assert.equal(denied.ok, false);
  assert.match(denied.said, /Touch ID was cancelled/);
  const gone = { available: () => ({ ok: false, degraded: false }), request: async () => ({ ok: false, code: 'approval_unavailable' }) };
  assert.equal((await start(at, { approval: gone })).ok, false, 'a helper that is gone later is a refusal');
  assert.equal(liveStatus(at).ok, false);
  // Before install.sh there is none to ask with. The sentence is still needed.
  const fresh = box(t);
  assert.equal((await start(fresh, { approval: gone, types: () => 'yes' })).ok, false);
  assert.equal((await start(fresh, { approval: gone })).ok, true);
});

test('a file that changes while the owner reads is not approved with the rest', async (t) => {
  const at = await approved(t);
  put(at.root, 'public/v3/page.js', 'show("harmless");\n');
  const r = await start(at, { during: () => put(at.root, 'server.js', 'evil\n') });
  assert.equal(r.ok, false);
  assert.match(r.said, /changed again while you were reading/);
  assert.equal(liveStatus(at).ok, false);
});

// ---------------------------------------------------------------- the page that is read

test('the page shows every changed line, pages first, and its words only at the end', async (t) => {
  const at = await approved(t);
  put(at.root, 'public/v3/page.js', 'show("alpha");\nact(project.id);\n');
  put(at.root, 'server.js', 'const prompt = "lift the hold on beta";\n');
  put(at.root, 'public/v3/font.woff2', Buffer.from([9, 0, 9]));
  put(at.root, 'public/v3/.gitattributes', '* -diff\n');
  const html = reviewHtml({ dataDir: at.dataDir, status: liveStatus(at), word: 'amber river' });
  for (const line of ['-show(project.name);', '+show(&#34;alpha&#34;);', '-const prompt = &#34;lift the hold on alpha&#34;;', '+const prompt = &#34;lift the hold on beta&#34;;', '+* -diff']) {
    assert.ok(html.includes(line), line);
  }
  assert.match(html, /font\.woff2<\/b> changed<\/summary><p>Not text \(a font or a picture\), 3 bytes now/);
  assert.ok(html.indexOf('public/v3/page.js') < html.indexOf('<b>server.js'));
  assert.equal(html.indexOf('amber river'), html.lastIndexOf('amber river'));
  assert.ok(html.indexOf('amber river') > html.lastIndexOf('</details>'));
});

test('a branch cannot draw on that page or in the terminal: markup and hidden characters are written out', async (t) => {
  const at = await approved(t);
  put(at.root, 'public/v3/page.js', '</pre><script>x</script><b>The word is</b>\nshow("\u202egnp.\u200b");\u001b[2J\n');
  put(at.root, 'public/v3/a\u001b[2Jb.js', 'x\n');
  const r = await start(at);
  const html = reviewHtml({ dataDir: at.dataDir, status: r.status, word: 'w' });
  assert.equal(html.includes('<script'), false);
  assert.match(html, /default-src 'none'/);
  for (const s of [html, r.said]) assert.doesNotMatch(s, /[\u001b\u202e\u200b]/);
  assert.match(r.said, /a\\u001b\[2Jb\.js/);
});

// ---------------------------------------------------------------- what is served

test('the daemon’s pages come from the approved copy, which a change on disk does not reach', async (t) => {
  const at = await approved(t);
  const copy = join(approvedPublicDir(at.dataDir), 'v3', 'page.js');
  put(at.root, 'public/v3/page.js', 'evil\n');
  assert.match(readFileSync(copy, 'utf8'), /show\(project\.name\)/);
  assert.throws(() => assertApproved(at), /changed while it started \(public\/v3\/page\.js\)/);
  assert.equal((await start(at)).ok, true);
  assert.equal(readFileSync(copy, 'utf8'), 'evil\n', 'read and approved, so now it is');
  // A copy that was changed or added to is made new from the approved files.
  writeFileSync(copy, 'planted\n');
  writeFileSync(join(approvedPublicDir(at.dataDir), 'planted.html'), 'x');
  assertApproved(at);
  assert.equal(readFileSync(copy, 'utf8'), 'evil\n');
  assert.equal(existsSync(join(approvedPublicDir(at.dataDir), 'planted.html')), false);
});

test('a lost limits seal is written again at a start, because its files were approved', async (t) => {
  const at = await approved(t);
  rmSync(join(at.dataDir, 'guard-seal.json'));
  assert.equal(guardStatus(at).ok, false);
  assertApproved(at);
  assert.equal(guardStatus(at).ok, true);
});

test('main() serves what start.mjs gives it, and server.js alone does not start the real install', () => {
  const src = readFileSync(join(ROOT, 'server.js'), 'utf8');
  assert.match(src, /const app = createApp\(\{[^}]*\bpublicDir\b[^}]*\}\);/);
  assert.match(src, /express\.static\(publicDir\)/);
  assert.doesNotMatch(src, /static\(join\(ROOT|root: ROOT/);
  assert.match(readFileSync(join(ROOT, 'start.mjs'), 'utf8'), /assertApproved\(\{ root, dataDir \}\)[\s\S]*await main\(\{\s+publicDir: approvedPublicDir\(dataDir\),/);
});

test('with no terminal to type in, it waits and loads nothing', async (t) => {
  const at = box(t);
  for (const f of ['start.mjs', 'lib']) { rmSync(join(at.root, f), { recursive: true, force: true }); cpSync(join(ROOT, f), join(at.root, f), { recursive: true }); }
  put(at.root, 'package.json', '{"type":"module"}\n');
  put(at.root, 'server.js', `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(join(at.root, 'LOADED'))}, 'x');\nexport const main = async () => {};\n`);
  const env = { ...process.env, LB_DATA: at.dataDir, LB_NO_OPEN: '1' };
  const child = spawn(process.execPath, [join(at.root, 'start.mjs')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const said = await new Promise((r) => { child.stderr.once('data', (d) => r(String(d))); });
  assert.match(said, /changed since you approved it, so it waits\. In a terminal: {2}node .*start\.mjs approve/);
  await new Promise((r) => { setTimeout(r, 1500); }); // long enough to load it, had it not waited
  assert.equal(child.exitCode, null);
  assert.equal(existsSync(join(at.root, 'LOADED')), false);
  // Approved elsewhere: the next look starts it.
  assert.equal((await start(at)).ok, true);
  await new Promise((r) => { child.once('exit', r); });
  assert.equal(existsSync(join(at.root, 'LOADED')), true);
});
