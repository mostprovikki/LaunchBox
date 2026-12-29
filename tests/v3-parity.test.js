// Nothing of v2 is lost in v3 (claude-scheduler-6ei.17): every method and path that public/v2
// asks LaunchBox for is asked for by public/v3 too, or stands in LEFT_OUT with the reason.
//
// The calls are read from the source. A scan that misses a call says that nothing is lost,
// so what it cannot read is a failure: a call with a method or path that is not in sight must
// be named in FORWARDS, each /api/ address in the source must belong to a call, and each call
// must be a route of server.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

/** What v2 asks for and v3 does not, and why that loses nothing. */
const LEFT_OUT = {
  'GET /api/v2/projects/:/branches': 'Today lists the branches of all projects: GET /api/v2/today has each one with its state and its vote',
};

/**
 * Calls whose method or path comes from somewhere else: the file, the call as it is written,
 * where the real ones stand, and the [method, path] of each. A number is a group of the match.
 */
const FORWARDS = [
  ['v2/pages/review.js', 'method, path, body', /\bact\(\s*('[A-Z]+'), (\w+\(id(?:, name)?\))/dg, [1, 2]],
  ['v2/pages/runs.js', "'POST', `/api/runs/${run.id}/${action}`", /\browAction\(\w+, '(\w+)'/dg, (m) => `POST /api/runs/:/${m[1]}`],
  ['v2/pages/runs-log.js', "'POST', `/api/runs/${run.id}/${action}`", /\bdoAction\(\w+, '(\w+)'/dg, (m) => `POST /api/runs/:/${m[1]}`],
  ['v3/dialogs.js', "'GET', path", /\boptional\(('[^']+')\)/dg, ['GET', 1]],
  ['v3/dialogs.js', "'POST', kind.plan, kind.ask(s)", /\bplan: ('[^']+')/dg, ['POST', 1]],
  ['v3/dialogs.js', "'POST', path, body", /\b(?:send: |write\()(['`]\/api)/dg, ['POST', 1]],
  ['v3/dialogs.js', "'POST', url, body", /\bwrite\('\w+', ('[^']+')/dg, ['POST', 1]],
  ['v3/palette.js', "'GET', path", /\b\w+: ('\/api\/[^']+')/dg, ['GET', 1]],
  ['v3/pages/projects.js', "'GET', path", /(?<=\.\.\.\[[^\]]*)('[^']+'|`[^`]+`)(?=[^\]]*\]\.map\(\(path\) => api\()/dg, ['GET', 1]],
  ['v3/pages/settings.js', "'POST', path", /\bpath: ('[^']+')/dg, ['POST', 1]],
  // Not a call: the browser loads the graph into a frame.
  ['v2/pages/graph.js', null, /\bsrc: (graphSrc\(id, ticket\))/dg, ['GET', 1]],
  ['v3/pages/projects.js', null, /<iframe [^>]*?\bsrc="\$\{esc\((`\$\{v2\(p\.id\)\}\/graph\.html)/dg, ['GET', 1]],
];

// ------------------------------------------------------------ reading the source

const blank = (s) => s.replace(/[^\n]/g, ' ');
/** The same text with its comments as spaces, so a place in it is a place in the file. */
const withoutComments = (src) => src.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, blank).replace(/(?<=^|\s)\/\/(?=\s|$).*$/gm, blank);

/** Where the string or template that starts at `i` ends (after its last quote). */
function endOfString(src, i) {
  const quote = src[i];
  for (let n = i + 1; n < src.length; n++) {
    if (src[n] === '\\') n++;
    else if (src[n] === quote) return n + 1;
    else if (quote === '`' && src.startsWith('${', n)) n = endOfGroup(src, n + 1) - 1;
  }
  throw new Error(`a string that does not end: ${src.slice(i, i + 60)}`);
}

/** Where the bracket that opens at `i` is closed (after it). `onComma` hears of each comma directly inside. */
function endOfGroup(src, i, onComma = () => {}) {
  for (let n = i + 1; n < src.length; n++) {
    if ('\'"`'.includes(src[n])) n = endOfString(src, n) - 1;
    else if ('([{'.includes(src[n])) n = endOfGroup(src, n) - 1;
    else if (')]}'.includes(src[n])) return n + 1;
    else if (src[n] === ',') onComma(n);
  }
  throw new Error(`a bracket that does not close: ${src.slice(i, i + 60)}`);
}

/** The calls of one file: {calls: ["METHOD path"], unread: [what could not be read]}. */
function callsOf(file, source, forwards = FORWARDS) {
  const src = withoutComments(source);
  const used = new Set(); // where the addresses stand that belong to a call
  const calls = new Set();
  const unread = [];

  // const name = '/api/…'  and  const name = (a, b) => `/api/…`
  const helpers = new Map();
  for (const m of src.matchAll(/\bconst (\w+) = (?:(?:\([^()]*\)|\w+) => )?(?=['`])/g)) helpers.set(m[1], m.index + m[0].length);

  /** The path that the expression at `i` gives, with ":" for each value in it, or null. */
  function pathAt(i) {
    if ('\'"`'.includes(src[i])) {
      used.add(i);
      const end = endOfString(src, i) - 1;
      let out = '';
      for (let n = i + 1; n < end; n++) {
        if (src[i] !== '`' || !src.startsWith('${', n)) { out += src[n]; continue; }
        out += pathAt(n + 2) ?? ':';
        n = endOfGroup(src, n + 1) - 1;
      }
      return out.split('?')[0];
    }
    const name = /^\w+/.exec(src.slice(i, i + 60))?.[0];
    return helpers.has(name) ? pathAt(helpers.get(name)) : null;
  }

  /** What the argument between two places may be: [condition or null, start, second start]. */
  function choicesAt(from, to) {
    const m = /^(\w+) \? ([^?]+?) : /.exec(src.slice(from, to));
    return m ? [m[1], from + m[1].length + 3, from + m[0].length] : [null, from];
  }

  const methodAt = (i) => /^'(GET|POST|PUT|DELETE|PATCH)'/.exec(src.slice(i, i + 9))?.[1] ?? null;
  const isApi = (path) => !!path?.startsWith('/api/');

  const mine = forwards.filter(([name]) => name === file);
  const met = new Set();
  for (const m of src.matchAll(/(?<!function |[.\w])(api|apiBlobUrl)\(/g)) {
    const open = m.index + m[0].length - 1;
    const commas = [];
    const end = endOfGroup(src, open, (n) => commas.push(n)) - 1;
    const text = src.slice(open + 1, end).trim();
    const forward = mine.find(([, call]) => call === text);
    if (forward) {
      met.add(forward);
      // Its address is read from the name of the action, so it belongs to this call.
      const at = src.indexOf('`/api/', open);
      if (at !== -1 && at < end) used.add(at);
      continue;
    }
    const starts = [open, ...commas].map((n) => n + 1 + /^\s*/.exec(src.slice(n + 1))[0].length);
    const ends = [...commas, end];
    let read;
    if (m[1] === 'apiBlobUrl') {
      // The path may be made just above, in the same function.
      const made = `const ${text} = `;
      const near = src.lastIndexOf(made, m.index);
      read = [['GET', pathAt(near === -1 ? starts[0] : near + made.length)]];
    } else if (starts.length > 1) {
      const [ifM, ...methods] = choicesAt(starts[0], ends[0]);
      const [ifP, ...paths] = choicesAt(starts[1], ends[1]);
      // Two choices that hang on the same thing are made together.
      const pairs = ifM && ifM === ifP ? methods.map((x, n) => [x, paths[n]]) : methods.flatMap((x) => paths.map((y) => [x, y]));
      read = pairs.map(([x, y]) => [methodAt(x), pathAt(y)]);
    }
    if (read?.every(([method, path]) => method && isApi(path))) for (const r of read) calls.add(r.join(' '));
    else unread.push(`${file}: ${m[1]}(${text})`);
  }

  for (const forward of mine) {
    const [, call, where, what] = forward;
    const found = [...src.matchAll(where)];
    if (!found.length || (call && !met.has(forward))) unread.push(`${file}: FORWARDS names ${call ?? where}, which is not there`);
    for (const m of found) {
      if (typeof what === 'function') { calls.add(what(m)); continue; }
      const method = typeof what[0] === 'string' ? what[0] : methodAt(m.indices[what[0]][0]);
      const path = pathAt(m.indices[what[1]][0]);
      if (method && isApi(path)) calls.add(`${method} ${path}`); else unread.push(`${file}: ${m[0]}`);
    }
  }

  for (const m of src.matchAll(/['"`](?=\/api\/)/g)) {
    if (!used.has(m.index)) unread.push(`${file}: ${src.slice(m.index, m.index + 60).split('\n')[0]} belongs to no call`);
  }
  return { calls: [...calls], unread };
}

const scripts = (ui) => readdirSync(join(ROOT, 'public', ui), { recursive: true }).filter((n) => /\.m?js$/.test(n)).sort()
  .map((name) => ({ file: `${ui}/${name}`, src: readFileSync(join(ROOT, 'public', ui, name), 'utf8') }));

/** calls: "METHOD path" -> the files that make it. */
function surfaceOf(ui) {
  const calls = new Map();
  const unread = [];
  for (const { file, src } of scripts(ui)) {
    const got = callsOf(file, src);
    unread.push(...got.unread);
    for (const call of got.calls) calls.set(call, [...(calls.get(call) ?? []), file]);
  }
  return { calls, unread };
}

const v2 = surfaceOf('v2');
const v3 = surfaceOf('v3');

// ------------------------------------------------------------ the tests

test('every call v2 makes is made by v3 or has a reason', () => {
  const lost = [...v2.calls].filter(([call]) => !v3.calls.has(call) && !Object.hasOwn(LEFT_OUT, call))
    .map(([call, files]) => `${call} (${files.join(', ')})`);
  assert.deepEqual(lost, [], 'v3 cannot do these: add them, or give the reason in LEFT_OUT');
});

test('each reason is for a call that v2 makes and v3 does not', () => {
  for (const [call, reason] of Object.entries(LEFT_OUT)) {
    assert.ok(v2.calls.has(call), `v2 does not make ${call}: remove it from LEFT_OUT`);
    assert.ok(!v3.calls.has(call), `v3 makes ${call} now: remove it from LEFT_OUT`);
    assert.ok(reason.length > 30, `${call} has no real reason`);
  }
});

test('every call in the source was read', () => {
  assert.deepEqual(v2.unread, []);
  assert.deepEqual(v3.unread, []);
  assert.ok(v2.calls.size > 50, `only ${v2.calls.size} calls were found in v2`);
});

test('every call is a route of the server', () => {
  const routes = new Set([...readFileSync(join(ROOT, 'server.js'), 'utf8').matchAll(/^\s*app\.(get|post|put|delete)\('(\/api\/[^']+)'/gm)]
    .map(([, method, path]) => `${method.toUpperCase()} ${path.replace(/:\w+/g, ':')}`));
  for (const [ui, { calls }] of Object.entries({ v2, v3 })) {
    assert.deepEqual([...calls.keys()].filter((call) => !routes.has(call)), [], `${ui} asks for what is not there, or it was read wrong`);
  }
});

test('v3 sends nobody back to v2', () => {
  // `/` will be v3, and a link to a page of the old version would then lead nowhere.
  for (const { file, src } of scripts('v3')) {
    assert.doesNotMatch(withoutComments(src), /present version|href=["']\/(?:v[12]\/?)?#/, `${file} links to another version of the page`);
  }
});

test('the scan reads each shape of a call', () => {
  const calls = (src) => { const r = callsOf('x.js', src, []); assert.deepEqual(r.unread, []); return r.calls; };
  assert.deepEqual(calls("api('GET', '/api/jobs?limit=3')"), ['GET /api/jobs']);
  assert.deepEqual(calls("api(\n  'PUT',\n  `/api/jobs/${enc(job.id)}`, { a: [1, 2] },\n)"), ['PUT /api/jobs/:']);
  assert.deepEqual(calls("const p = (a) => `/api/p/${enc(a)}`;\nconst q = (a) => `${p(a)}/q`;\napi('POST', `${q(1)}/go`, {});"), ['POST /api/p/:/q/go']);
  assert.deepEqual(calls("const ALL = '/api/all';\napi('GET', ALL)"), ['GET /api/all']);
  assert.deepEqual(calls("api('GET', `/api/runs?limit=1${job ? `&job=${enc(job)}` : ''}`)"), ['GET /api/runs']);
  // A new thing is posted, an old one is put: the other two pairs do not exist.
  assert.deepEqual(calls("api(isNew ? 'POST' : 'PUT', isNew ? '/api/jobs' : `/api/jobs/${id}`, body)"), ['POST /api/jobs', 'PUT /api/jobs/:']);
  assert.deepEqual(calls("const path = `/api/s/${id}/image`;\nimages.set(key, apiBlobUrl(path))"), ['GET /api/s/:/image']);
  assert.deepEqual(calls("// api('GET', '/api/old')\n/* api('GET', '/api/older') */\nx(); // or '/api/x'"), []);
});

test('the scan says what it cannot read', () => {
  const unread = (src, forwards = []) => callsOf('x.js', src, forwards).unread.length;
  assert.equal(unread("api('GET', where)"), 1);
  assert.equal(unread('api(method, path)'), 1);
  assert.equal(unread('api(...args)'), 1);
  assert.equal(unread("frame.src = '/api/frame';"), 1, 'an address that belongs to no call');
  assert.equal(unread("api('GET', '/api/a')", [['x.js', "'GET', path", /go\(('[^']+')\)/dg, ['GET', 1]]]), 1, 'a line of FORWARDS that is out of date');
});
