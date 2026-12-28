// The Sessions page of /v3 (claude-scheduler-6ei.14): the list, one session with its talk,
// resume, rename and delete, and what a poll must leave alone. Rows have the shape of
// GET /api/sessions, turns that of GET /api/sessions/:id/conversation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const PAGE = '<!doctype html><html data-theme="light"><body><main id="main"><div id="page"></div></main><div id="toast"></div></body></html>';
const dom = new JSDOM(PAGE, { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
globalThis.window = dom.window;
for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
const real = { fetch: globalThis.fetch, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };

const settle = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const text = (n) => n.textContent.replace(/\s+/g, ' ').trim();
const words = (s) => text($(s));

// ------------------------------------------------------------ the data
const at = (days, h = 0, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.toISOString(); };
const session = (id, o = {}) => ({
  id, cwd: '/Users/kim/code/tidepool', cwdGuessed: false, customTitle: null, aiTitle: null, firstPrompt: `First words of ${id}`,
  firstTs: at(-1, 20), lastTs: at(-1, 21, 10), mtimeMs: 1000, sizeBytes: 2_100_000, tokIn: 400_000, tokOut: 12_000,
  models: { 'claude-opus-4-5': { turns: 62 }, 'claude-haiku-4-5': { turns: 38 } }, running: false, runs: [], entrypoint: 'cli', ...o,
});
const RUN = [{ runId: 'r1', jobId: 'j1', jobName: 'tidepool: Import wizard', status: 'ok', createdAt: at(-1) }];
const you = (s) => ({ role: 'user', text: s });
const claude = (s) => ({ role: 'assistant', text: s });
const use = (id, tool, input) => ({ role: 'tool_use', toolUseId: id, tool, input });
const result = (id, o = {}) => ({ role: 'tool_result', toolUseId: id, text: '', isError: false, ...o });
const fail = (status, code, error = `server says ${code}`) => ({ status, body: { code, error } });

// ------------------------------------------------------------ the page
let copies = 0;
/** `talks`: id -> turns. `replies`: "METHOD path" -> a body, a fail(), or a function that gives one. */
async function open(t, sessions, { hash = '#sessions', talks = {}, replies = {}, hidden = [], root = '/Users/kim/.claude/projects', narrow = false } = {}) {
  const world = { sessions, talks, replies, hidden, down: false };
  const calls = [];
  const timers = new Map();
  globalThis.setInterval = (fn, ms) => { const id = { ms }; timers.set(id, fn); return id; };
  globalThis.clearInterval = (id) => timers.delete(id);
  window.matchMedia = () => ({ matches: narrow, addEventListener() {}, removeEventListener() {} });
  globalThis.fetch = async (path, init = {}) => {
    const name = `${init.method ?? 'GET'} ${path}`;
    calls.push({ name, body: init.body && JSON.parse(init.body) });
    if (world.down) throw new TypeError('refused');
    const [, id, child] = path.match(/^\/api\/sessions(?:\/([^/]+))?(?:\/(.+))?$/) ?? assert.fail(`the page asked for ${name}`);
    const row = [...world.sessions, ...world.hidden].find((s) => s.id === id);
    let out;
    if (name in world.replies) out = world.replies[name];
    else if (init.method && init.method !== 'GET') out = { ok: true };
    else if (!id) out = { sessions: world.sessions, hidden: world.hidden.length, root };
    else if (!row) out = fail(404, undefined, 'not found');
    else if (!child) out = { session: row };
    else if (child === 'conversation') out = { session: row, turns: world.talks[id] ?? [] };
    else assert.fail(`the page asked for ${name}`);
    if (typeof out === 'function') out = await out();
    const status = out.body ? out.status : 200;
    return { ok: status < 400, status, text: async () => JSON.stringify(out.body ?? out), blob: async () => new Blob(['x']) };
  };
  $('#toast').innerHTML = '';
  $('#page').innerHTML = '';
  history.replaceState(null, '', `/v3${hash}`);
  // The real router, a new one for each test, so an address does what it does in the app.
  const n = ++copies;
  let onHash = null;
  const listen = window.addEventListener;
  window.addEventListener = (name, fn, ...more) => { if (name === 'hashchange') onHash = fn; listen.call(window, name, fn, ...more); };
  const router = await import(`../public/v3/router.js?sessions=${n}`);
  window.addEventListener = listen;
  const { default: page } = await import(`../public/v3/pages/sessions.js?sessions=${n}`);
  router.registerRoute('sessions', page);
  router.registerRoute('today', (_, host) => { host.innerHTML = '<h1>Today</h1>'; });
  router.startRouter();
  t.after(async () => {
    location.hash = '#today';
    await settle();
    window.removeEventListener('hashchange', onHash);
    Object.assign(globalThis, real);
    assert.equal(timers.size, 0, 'the page leaves no timer behind');
  });
  await settle();
  return {
    world,
    wrote: () => calls.filter((c) => !c.name.startsWith('GET ')),
    count: (name) => calls.filter((c) => c.name === name).length,
    poll: async () => { for (const fn of [...timers.values()]) fn(); await settle(); },
    go: async (to) => { location.hash = to; await settle(); },
  };
}

const later = () => { let go; const p = new Promise((r) => { go = r; }); return { reply: () => p, go }; };
const items = () => $$('.item').map((n) => text(n.querySelector('b')));
const item = (name) => $$('.item').find((n) => text(n.querySelector('b')) === name);
const acts = () => $$('.ph .acts > .btn').map((n) => text(n) + (n.disabled ? ' (off)' : ''));
const act = (name) => $(`.ph .acts [data-act="${name}"]`);
const press = async (node) => { assert.ok(node, 'the control is there'); node.focus(); node.click(); await settle(); };
const fact = (name) => text($$('.facts > div').find((n) => text(n.querySelector('dt')) === name).querySelector('dd'));
const type = (node, s) => { node.value = s; node.dispatchEvent(new window.Event('input', { bubbles: true })); };
const search = (s) => type($('input[type=search]'), s);
const filter = (name) => press($$('.seg button').find((n) => text(n) === name));
const key = async (node, k) => { node.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true })); await settle(); };
const talk = () => $$('.talk').map((n) => [text(n.children[0]), ...[...n.children[1].children].map((c) => text(c.querySelector('summary') ?? c))]);

// ------------------------------------------------------------ what may be done

test('a live session offers no delete', async (t) => {
  const { world, poll } = await open(t, [session('s1', { running: true })], { hash: '#sessions/s1' });
  assert.deepEqual(acts(), ['Resume in Terminal (off)', 'Rename (off)'], 'the server refuses to rename it, too');
  assert.equal(words('.reason'), 'It is running. You can resume, rename or delete it when it ends.');
  assert.equal($('.ph [data-mutating]'), null, 'the sweep of main.js must not switch them on again');
  assert.match(words('.item'), /Running$/);

  world.sessions = [session('s1')];
  await poll();
  assert.deepEqual(acts(), ['Resume in Terminal', 'Rename', 'Delete']);
  assert.equal($('.reason'), null);
  assert.equal($$('.ph .acts .btn:not([data-mutating])').length, 0);
});

test('a session that goes live takes back the first tap on Delete', async (t) => {
  const { world, poll } = await open(t, [session('s1')], { hash: '#sessions/s1' });
  await press(act('delete'));
  world.sessions = [session('s1', { running: true })];
  await poll();
  assert.equal(act('delete'), null);
  world.sessions = [session('s1')];
  await poll();
  assert.equal(text(act('delete')), 'Delete');
});

test('a session whose folder is gone says so, and can still be deleted', async (t) => {
  await open(t, [session('s1', { cwdGuessed: true, cwd: '/no/such' })], { hash: '#sessions/s1' });
  assert.deepEqual(acts(), ['Resume in Terminal (off)', 'Rename', 'Delete']);
  assert.equal(words('.reason'), 'Its folder is gone, so it cannot be resumed.');
  assert.equal(words('.ph p'), 'a folder that is gone, yesterday 21:10');
  assert.equal(words('.item small'), 'a folder that is gone');
});

test('a folder that turns out to be gone when it is resumed says so from then on', async (t) => {
  const { wrote } = await open(t, [session('s1')], {
    hash: '#sessions/s1', replies: { 'POST /api/sessions/s1/resume': fail(500, undefined, "the run's working directory is not an existing directory") },
  });
  await press(act('resume'));
  assert.equal(wrote().length, 1);
  assert.equal(words('#toast'), 'Its folder is gone, so it cannot be resumed.');
  assert.equal(words('.reason'), 'Its folder is gone, so it cannot be resumed.');
  assert.deepEqual(acts(), ['Resume in Terminal (off)', 'Rename', 'Delete']);
});

test('resume opens Terminal, once', async (t) => {
  const wait = later();
  const { wrote } = await open(t, [session('s1', { customTitle: 'Import wizard' })], { hash: '#sessions/s1', replies: { 'POST /api/sessions/s1/resume': wait.reply } });
  await press(act('resume'));
  assert.deepEqual(acts(), ['One moment… (off)', 'Rename (off)', 'Delete (off)']);
  wait.go({ ok: true });
  await settle();
  assert.deepEqual(wrote().map((c) => c.name), ['POST /api/sessions/s1/resume']);
  assert.equal(words('#toast'), 'Opened “Import wizard” in Terminal.');
  assert.equal(document.activeElement, act('resume'), 'the focus is back');
});

test('delete takes two taps, then Touch ID, and the session leaves the list', async (t) => {
  const wait = later();
  const { wrote, world } = await open(t, [session('s1'), session('s2')], { hash: '#sessions/s1', replies: { 'DELETE /api/sessions/s1': wait.reply } });
  await press(act('delete'));
  assert.equal(text(act('delete')), 'Delete it for good');
  assert.equal(document.activeElement, act('delete'));
  assert.deepEqual(wrote(), []);
  await press(act('delete'));
  assert.deepEqual(wrote().map((c) => c.name), ['DELETE /api/sessions/s1']);
  assert.deepEqual(acts(), ['Resume in Terminal (off)', 'Rename (off)', 'Waiting for Touch ID… (off)']);
  world.sessions = [session('s2')];
  wait.go({ ok: true, id: 's1' });
  await settle();
  assert.equal(location.hash, '#sessions');
  assert.deepEqual(items(), ['First words of s2']);
  assert.equal(words('#toast'), 'Session deleted.');
});

test('the first tap on Delete is forgotten by any other tap and by another session', async (t) => {
  const { go, wrote } = await open(t, [session('s1'), session('s2')], { hash: '#sessions/s1' });
  await press(act('delete'));
  await filter('Yours');
  assert.equal(text(act('delete')), 'Delete');
  await press(act('delete'));
  await go('#sessions/s2');
  await go('#sessions/s1');
  assert.equal(text(act('delete')), 'Delete');
  assert.deepEqual(wrote(), []);
});

test('a refused delete keeps the session and says why', async (t) => {
  const { world } = await open(t, [session('s1')], { hash: '#sessions/s1' });
  for (const [reply, said] of [
    [fail(403, 'approval_denied'), 'Touch ID was cancelled. Nothing was deleted.'],
    [fail(403, 'approval_timeout'), 'Touch ID got no answer. Nothing was deleted.'],
    [fail(409, undefined, 'that session is running'), 'that session is running'],
  ]) {
    world.replies['DELETE /api/sessions/s1'] = reply;
    await press(act('delete'));
    await press(act('delete'));
    assert.equal(words('#toast'), said);
    assert.equal(location.hash, '#sessions/s1');
    assert.equal(text(act('delete')), 'Delete');
  }
});

test('rename: the name is a field, a poll keeps what is typed, Enter saves', async (t) => {
  const { world, poll, wrote } = await open(t, [session('s1', { aiTitle: 'Old name' })], { hash: '#sessions/s1' });
  await press(act('rename'));
  const box = $('.ph input');
  assert.deepEqual([box.value, document.activeElement], ['Old name', box]);
  assert.deepEqual(acts(), ['Save name', 'Cancel']);
  type(box, '  New name ');
  world.sessions = [session('s1', { aiTitle: 'Another name', mtimeMs: 2000 })];
  await poll();
  assert.equal($('.ph input'), box);
  assert.equal(box.value, '  New name ');

  world.replies['POST /api/sessions/s1/rename'] = fail(409, undefined, 'try again in a minute');
  await key(box, 'Enter');
  assert.equal(words('#toast'), 'try again in a minute');
  assert.equal($('.ph input').value, '  New name ', 'a refusal keeps the text');

  const renamed = session('s1', { customTitle: 'New name', mtimeMs: 3000 });
  world.replies['POST /api/sessions/s1/rename'] = () => { world.sessions = [renamed]; return { session: renamed }; };
  await key($('.ph input'), 'Enter');
  assert.deepEqual(wrote().map((c) => c.body), [{ name: 'New name' }, { name: 'New name' }]);
  assert.equal(words('.ph h2'), 'New name');
  assert.deepEqual(items(), ['New name']);
  assert.equal(document.activeElement, act('rename'));
});

test('rename: Escape, Cancel and an unchanged name write nothing; an empty one is refused', async (t) => {
  const { wrote } = await open(t, [session('s1', { aiTitle: 'Old name' })], { hash: '#sessions/s1' });
  await press(act('rename'));
  type($('.ph input'), 'x');
  await key($('.ph input'), 'Escape');
  assert.equal(words('.ph h2'), 'Old name');
  await press(act('rename'));
  assert.equal($('.ph input').value, 'Old name');
  await press(act('cancel'));
  await press(act('rename'));
  await press(act('save'));
  assert.equal(words('.ph h2'), 'Old name');
  await press(act('rename'));
  type($('.ph input'), '  ');
  await press(act('save'));
  assert.equal(words('#toast'), 'Type a name first.');
  assert.equal(document.activeElement, $('.ph input'));
  assert.deepEqual(wrote(), []);
});

// ------------------------------------------------------------ the list

test('search looks at names and first messages, also of a session with a name', async (t) => {
  await open(t, [
    session('s1', { customTitle: 'Import wizard', firstPrompt: 'The columns lose their order' }),
    session('s2', { aiTitle: 'Slow backup', firstPrompt: 'It takes 40 minutes', cwd: '/code/kite' }),
  ]);
  assert.equal($('input[type=search]').placeholder, 'Search names and first messages');
  for (const [q, want] of [['WIZARD', ['Import wizard']], ['columns', ['Import wizard']], ['40 min', ['Slow backup']], ['', ['Import wizard', 'Slow backup']]]) {
    search(q);
    assert.deepEqual(items(), want, q);
  }
  search('nothing like it');
  assert.equal(words('.ls'), 'No session matchesTry another word or filter.');
});

test('the filters: All, Yours, LaunchBox, together with the search', async (t) => {
  await open(t, [session('s1'), session('s2', { runs: RUN })]);
  assert.deepEqual($$('.seg button').map(text), ['All', 'Yours', 'LaunchBox']);
  await filter('Yours');
  assert.deepEqual(items(), ['First words of s1']);
  assert.equal($('.seg [aria-pressed="true"]').textContent, 'Yours');
  assert.equal(text(document.activeElement), 'Yours', 'the focus stays');
  search('s2');
  assert.deepEqual(items(), []);
  await filter('LaunchBox');
  assert.deepEqual(items(), ['First words of s2']);
});

test('no session yet: it says where LaunchBox looks', async (t) => {
  await open(t, [], { root: '/Users/kim/elsewhere' });
  assert.equal(words('.ls'), 'No sessions yetLaunchBox reads them from ~/elsewhere.');
  assert.equal(words('.pane'), 'Pick a sessionWhat was said opens here.');
});

test('a list that cannot be read says why and can be asked again', async (t) => {
  const { world } = await open(t, [session('s1')], { replies: { 'GET /api/sessions': fail(501, undefined, 'the sessions index is not available') } });
  assert.match(words('.ls'), /^The sessions could not be readthe sessions index is not available/);
  delete world.replies['GET /api/sessions'];
  await press($('.ls [data-act="reload"]'));
  assert.deepEqual(items(), ['First words of s1']);
});

// ------------------------------------------------------------ one session

test('the facts: tokens, models, started by, size', async (t) => {
  const { go } = await open(t, [session('s1'), session('s2', { runs: RUN, models: {}, tokIn: 0, tokOut: 0 })], { hash: '#sessions/s1' });
  assert.deepEqual(['Tokens', 'Models', 'Started by', 'Size'].map(fact), ['412k', 'Opus 62%, Haiku 38%', 'You', '2 MB']);
  assert.equal(words('.ph p'), '~/code/tidepool, yesterday 21:10');
  assert.equal($('.item[aria-current]'), item('First words of s1'));
  await go('#sessions/s2');
  assert.deepEqual(['Models', 'Started by'].map(fact), ['Not known', 'LaunchBox']);
});

test('the talk: who said what, and every tool folded', async (t) => {
  await open(t, [session('s1', { runs: RUN })], { hash: '#sessions/s1', talks: { s1: [
    you('Work on td-18.'),
    claude('I look first.'),
    use('t1', 'Edit', { file_path: 'src/wizard.js', old_string: 'a', new_string: 'b' }),
    result('t1', { toolUseResult: { structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-old <b>', '+new'] }] } }),
    use('t2', 'Bash', { command: 'npm test' }),
    result('t2', { isError: true, text: 'not ok', toolUseResult: { stdout: '1 failed', stderr: 'oh no' } }),
    claude('Done.'),
    you('Thanks.'),
  ] } });
  assert.deepEqual(talk(), [
    ['LaunchBox', 'Work on td-18.'],
    ['Claude', 'I look first.', 'Edit src/wizard.js · 1 hunk', 'Bash npm test failed', 'Done.'],
    ['You', 'Thanks.'],
  ]);
  const [edit, bash] = $$('details.tool');
  assert.ok(!edit.open && !bash.open);
  edit.querySelector('summary').click();
  await settle();
  assert.deepEqual([...edit.querySelectorAll('pre span')].map((n) => [n.className, n.textContent]), [['t', '@@ -1,1 +1,1 @@'], ['d', '-old <b>'], ['a', '+new']]);
  bash.querySelector('summary').click();
  await settle();
  assert.equal(text(bash.querySelector('pre')), '$ npm test 1 failed oh no');
});

test('what a server sends is text, never markup', async (t) => {
  const evil = '<img src=x onerror=alert(1)>';
  await open(t, [session('s"1', { customTitle: evil, cwd: `/code/${evil}`, models: { [evil]: { turns: 1 } } })], {
    hash: `#sessions/${encodeURIComponent('s"1')}`,
    replies: { 'GET /api/sessions/s%221/conversation': { turns: [you(evil), claude(evil), use('t', evil, { [evil]: evil }), result('t', { text: evil }), { role: evil, text: evil }] } },
  });
  assert.equal($$('.talk').length, 2);
  for (const n of $$('details.tool')) n.querySelector('summary').click();
  await settle();
  assert.equal($$('details.tool pre').length, 2);
  assert.equal($('#page img'), null);
});

test('a long talk loads in parts', async (t) => {
  const turns = Array.from({ length: 150 }, (_, i) => (i % 2 ? claude(`answer ${i}`) : you(`word ${i}`)));
  await open(t, [session('s1')], { hash: '#sessions/s1', talks: { s1: turns } });
  assert.equal($$('.talk').length, 60);
  const first = $('.talk');
  const more = () => $('[data-act="more"]');
  assert.equal(text(more()), 'Show 60 more');
  await press(more());
  assert.equal($$('.talk').length, 120);
  assert.equal($('.talk'), first, 'the old ones are not drawn again');
  assert.equal(text(more()), 'Show 30 more');
  assert.equal(document.activeElement, more());
  await press(more());
  assert.equal($$('.talk').length, 150);
  assert.equal(more(), null);
});

test('one step with many tools loads in parts too, and all of it can be asked for', async (t) => {
  const turns = [you('Go.'), ...Array.from({ length: 200 }, (_, i) => [use(`t${i}`, 'Read', { file_path: `f${i}` }), result(`t${i}`, { text: 'x' })]).flat()];
  await open(t, [session('s1')], { hash: '#sessions/s1', talks: { s1: turns } });
  assert.equal($$('details.tool').length, 59);
  await press($('[data-act="all"]'));
  assert.equal($$('details.tool').length, 200);
  assert.equal($$('.talk').length, 2);
});

test('a pasted image is read with the key and shown; one that is gone says so', async (t) => {
  const uuid = '11111111-1111-1111-1111-111111111111';
  const base = `GET /api/sessions/s1/image/${uuid}`;
  const { count } = await open(t, [session('s1')], {
    hash: '#sessions/s1', replies: { [`${base}/0`]: { ok: true }, [`${base}/1`]: fail(404) },
    talks: { s1: [{ role: 'user', note: '[2 pasted images]', images: [{ uuid, i: 0 }, { uuid, i: 1 }] }] },
  });
  assert.equal(count(`${base}/0`), 1);
  assert.match($('.talk img').src, /^blob:/);
  assert.equal($('.talk img').alt, 'Pasted image 1 of 2');
  assert.equal(words('.talk > div'), 'Pasted image 2 of 2 is not available.');
});

// ------------------------------------------------------------ a poll

test('a poll does not read or draw an open session again unless it changed', async (t) => {
  const turns = [you('Go.'), use('t1', 'Bash', { command: 'npm test' })];
  const { world, poll, count } = await open(t, [session('s1', { running: true })], { hash: '#sessions/s1', talks: { s1: turns } });
  const conversation = 'GET /api/sessions/s1/conversation';
  const tool = $('details.tool');
  tool.querySelector('summary').click();
  await settle();
  assert.match(text(tool), /No result is written down\./);
  const seen = [];
  const watch = new window.MutationObserver((r) => seen.push(...r));
  watch.observe($('.pane'), { childList: true, subtree: true, characterData: true, attributes: true });
  await poll();
  await poll();
  assert.equal(count(conversation), 1);
  assert.equal(seen.length, 0, 'nothing was touched');
  watch.disconnect();

  world.talks.s1 = [...turns, result('t1', { text: '213 passed' }), claude('All pass.')];
  world.sessions = [session('s1', { running: true, mtimeMs: 2000 })];
  await poll();
  assert.equal(count(conversation), 2);
  assert.equal($('details.tool'), tool, 'the same tool');
  assert.ok(tool.open, 'and still open');
  assert.match(text(tool), /213 passed/);
  assert.deepEqual(talk().at(-1), ['Claude', 'Bash npm test', 'All pass.']);
});

test('a slow talk of the session before is not drawn into the next one', async (t) => {
  const wait = later();
  const { go } = await open(t, [session('s1'), session('s2')], {
    hash: '#sessions/s1', talks: { s2: [you('two')] }, replies: { 'GET /api/sessions/s1/conversation': wait.reply },
  });
  assert.match(words('.in-pane'), /Reading what was said…/);
  await go('#sessions/s2');
  assert.deepEqual(talk(), [['You', 'two']]);
  wait.go({ turns: [you('one')] });
  await settle();
  search('s'); // draws once more
  assert.deepEqual(talk(), [['You', 'two']]);
});

test('another session shows its own talk, also when both files look the same', async (t) => {
  const { go } = await open(t, [session('s1'), session('s2')], { hash: '#sessions/s1', talks: { s1: [you('one')], s2: [you('two')] } });
  assert.deepEqual(talk(), [['You', 'one']]);
  await go('#sessions/s2');
  assert.deepEqual(talk(), [['You', 'two']]);
});

test('LaunchBox stops answering: the last answer stays', async (t) => {
  const { world, poll } = await open(t, [session('s1')], { hash: '#sessions/s1', talks: { s1: [you('one')] } });
  world.down = true;
  await poll();
  assert.deepEqual(items(), ['First words of s1']);
  assert.deepEqual(talk(), [['You', 'one']]);
  assert.equal($('#toast').textContent, '', 'the banner says it');
});

test('a talk that cannot be read says so and is asked for again', async (t) => {
  const { world, poll } = await open(t, [session('s1')], {
    hash: '#sessions/s1', talks: { s1: [you('one')] }, replies: { 'GET /api/sessions/s1/conversation': fail(500, undefined, 'disk is gone') },
  });
  assert.match(words('.in-pane'), /What was said could not be read\. disk is gone/);
  delete world.replies['GET /api/sessions/s1/conversation'];
  await poll();
  assert.deepEqual(talk(), [['You', 'one']]);
});

// ------------------------------------------------------------ the address

test('an address may name a session the list leaves out, or one that is not there', async (t) => {
  const { go } = await open(t, [session('s1')], { hash: '#session/h1', hidden: [session('h1')], talks: { h1: [you('hidden')] } });
  assert.equal(words('.ph h2'), 'First words of h1');
  assert.deepEqual(talk(), [['You', 'hidden']]);
  await go('#sessions/zz');
  assert.match(words('.pane'), /^This session is not here/);
  await press(item('First words of s1'));
  assert.equal(location.hash, '#sessions/s1');
});

test('a narrow window shows the list or the session, with a way back', async (t) => {
  await open(t, [session('s1')], { narrow: true });
  assert.ok(!$('.list').hidden && $('.pane').hidden);
  await press(item('First words of s1'));
  assert.ok($('.list').hidden && !$('.pane').hidden);
  const back = $('.pane [data-act="back"]');
  assert.equal(document.activeElement, back);
  await press(back);
  assert.ok(!$('.list').hidden);
  assert.equal(document.activeElement, item('First words of s1'));
});
