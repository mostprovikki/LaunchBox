// The rules of public/v3 (claude-scheduler-6ei.8): those of
// tests/frontend-v2-conventions.test.js and tests/frontend-conventions.test.js, and
// two of its own: no address of another host, and the stylesheet is the design's.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const ROOT = join(import.meta.dirname, '..');
const V3 = join(ROOT, 'public', 'v3');
const DESIGN = join(ROOT, 'docs', 'design', 'v3');

const files = readdirSync(V3, { recursive: true }).filter((n) => /\.(m?js|css|html)$/.test(n))
  .map((name) => ({ name, src: readFileSync(join(V3, name), 'utf8') }));
const js = files.filter((f) => /\.m?js$/.test(f.name));

function offenders(list, re) {
  return list.flatMap(({ name, src }) => [...src.matchAll(re)]
    .map((m) => `${name}:${src.slice(0, m.index).split('\n').length} ${m[0].slice(0, 80)}`));
}

test('the scan sees the /v3 files', () => {
  const names = files.map((f) => f.name);
  for (const want of ['index.html', 'main.js', 'router.js', 'chrome.js', 'ui.js', 'paint.js', 'assets/v3.css', 'assets/theme.js']) {
    assert.ok(names.includes(want), `${want} is scanned`);
  }
});

test('no /v3 module calls fetch() or opens an EventSource', () => {
  assert.deepEqual(offenders(js, /\bfetch\s*\(|\bnew\s+(EventSource|XMLHttpRequest|WebSocket)\b|\bsendBeacon\s*\(/g), [],
    'use api() from ../v2/api.js: it sends the key and knows when LaunchBox does not answer');
});

test('a /v3 module that names an /api/ address takes api() from v2', () => {
  for (const { name, src } of js) {
    if (!/['"`]\/api\//.test(src)) continue;
    assert.match(src, /from\s+['"](\.\.\/)+v2\/api\.js['"]/, `${name} names /api/ but does not import ../v2/api.js`);
  }
});

test('/v3 imports only files that exist, from v3 or v2', () => {
  let count = 0;
  for (const { name, src } of js) {
    for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) {
      count++;
      assert.match(m[1], /^\.\.?\//, `${name} imports ${m[1]}: only relative paths`);
      const target = join(dirname(join(V3, name)), m[1]);
      assert.match(relative(join(ROOT, 'public'), target), /^v[23]\//, `${name} imports ${m[1]}, outside v2 and v3`);
      assert.doesNotThrow(() => readFileSync(target), `${name} imports ${m[1]}, which is not there`);
    }
  }
  assert.ok(count > 5, 'the scan found the imports');
});

// A namespace is a name, never a request. It stands in the stylesheet's own drawings.
const NAMESPACE = 'http://www.w3.org/2000/svg';
const otherHosts = (list) => offenders(
  list.map((f) => ({ ...f, src: f.src.replaceAll(NAMESPACE, '') })),
  /\b(?:https?|wss?):\/\/|(?:src|href)\s*=\s*["']?\/\/|url\(\s*["']?\/\/|@import\b/gi,
);

test('no /v3 file names another host', () => {
  assert.equal(otherHosts([{ name: 'a', src: 'x "https://a.example/x"' }]).length, 1, 'the scan sees an address');
  assert.equal(otherHosts([{ name: 'a', src: '<link href="//a.example/x">' }]).length, 1, 'and one without http');
  assert.deepEqual(otherHosts(files), []);
});

// Two shapes put a title on a control: markup, and v2's el() builder.
const TITLE = /<(?:button|a|input|select|textarea)\b[^>]*\stitle\s*=|\bel\(\s*['"](?:button|a|input|select|textarea)['"]\s*,\s*\{[^}]*\btitle['"]?\s*:/gi;

test('no control carries a native title', () => {
  assert.equal(offenders([{ name: 'a', src: '<button class="x" title="Run">' }, { name: 'b', src: "el('a', { title: 'Go' })" }], TITLE).length, 2);
  assert.deepEqual(offenders(files, TITLE), [], 'use data-tip: a native title is slow and the keyboard cannot reach it');
});

test('the page has no script of its own in the markup', () => {
  const html = files.find((f) => f.name === 'index.html').src;
  const scripts = [...html.matchAll(/<script\b([^>]*)>([^<]*)<\/script>/g)];
  assert.equal(scripts.length, 2);
  for (const [, attrs, body] of scripts) {
    assert.match(attrs, /\bsrc="\/v3\//);
    assert.equal(body, '');
  }
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i);
});

test('the stylesheet is the design file, but for where the fonts lie', () => {
  const plain = (path) => readFileSync(path, 'utf8').replace(/url\("[^"]*?([\w-]+\.woff2)"\)/g, 'url("$1")');
  assert.equal(plain(join(V3, 'assets', 'v3.css')), plain(join(DESIGN, 'v3.css')),
    'change docs/design/v3/v3.css and copy it, or the design and the page drift apart');
});

test('each font the stylesheet names is there, is the design file, and has its licence', () => {
  const css = files.find((f) => f.name === 'assets/v3.css').src;
  const fonts = [...css.matchAll(/url\("([^"]+\.woff2)"\)/g)].map((m) => m[1]);
  assert.equal(fonts.length, 5);
  for (const font of fonts) {
    const shipped = readFileSync(join(V3, 'assets', font));
    assert.ok(shipped.equals(readFileSync(join(DESIGN, 'fonts', font.split('/').at(-1)))), font);
  }
  const notice = readFileSync(join(ROOT, 'NOTICE'), 'utf8');
  for (const [mine, designs] of [['bricolage-grotesque', 'bricolage'], ['instrument-sans', 'instrument'], ['ibm-plex-mono', 'plex']]) {
    const path = `LICENSES/${mine}-OFL.txt`;
    assert.equal(readFileSync(join(ROOT, path), 'utf8'), readFileSync(join(DESIGN, 'fonts', `LICENSE-${designs}.txt`), 'utf8'));
    assert.ok(notice.includes(path), `NOTICE names ${path}`);
  }
});
