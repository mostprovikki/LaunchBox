// The /v2 route-walk gate's own tests (claude-scheduler-btv.13 / E1).
//
// A gate nobody tested is a gate that can quietly stop catching things — this
// repo has already shipped three wrong versions of one source-scan check
// (memory: mutate-lint-gates-in-every-offender-shape), and a walk that reports
// "clean" because its rules are broken is worse than no walk at all.
//
// So the rules live in tools/qa/audit-rules.mjs, pure and DOM-free, and are
// tested here against known-answer cases: WCAG's own published ratios, colours
// taken from the /v2 stylesheets, and the route list read back out of main.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { JSDOM } from 'jsdom';
import {
  AA_NORMAL, AA_LARGE, MIN_PAGE_TEXT_LEN,
  isLargeText, requiredRatio, parseColor, luminance, contrastRatio, composite,
  isStrandedLightSurface, isAllowedConsole, isAllowedRequestFailure,
  evaluateRoute, summarise, V2_ROUTES, resolveHash, isWalkable,
  ALLOWED_CONSOLE, ALLOWED_REQUEST_FAILURES, WALK_WIDTHS, SENTINEL_ATTR, V3_ROUTES, WALKS, uiOf,
} from '../tools/qa/audit-rules.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');

// ------------------------------------------------------------ colour maths

test('contrastRatio reproduces the reference values WCAG itself publishes', () => {
  const white = { r: 255, g: 255, b: 255, a: 1 };
  const black = { r: 0, g: 0, b: 0, a: 1 };
  // Known answers, not self-consistency: black on white is exactly 21:1, and a
  // colour against itself is exactly 1:1.
  assert.equal(Math.round(contrastRatio(black, white) * 100) / 100, 21);
  assert.equal(contrastRatio(white, white), 1);
  // #767676 on white is the canonical "just passes AA at 4.5" grey.
  const grey = { r: 0x76, g: 0x76, b: 0x76, a: 1 };
  const r = contrastRatio(grey, white);
  assert.ok(r >= 4.5 && r < 4.6, `#767676 on white should be just over 4.5:1, got ${r}`);
  // …and one shade lighter fails, which is the property the gate depends on.
  assert.ok(contrastRatio({ r: 0x80, g: 0x80, b: 0x80, a: 1 }, white) < 4.5);
});

test('luminance is monotonic and bounded', () => {
  assert.equal(luminance({ r: 0, g: 0, b: 0 }), 0);
  assert.equal(Math.round(luminance({ r: 255, g: 255, b: 255 }) * 1000) / 1000, 1);
  assert.ok(luminance({ r: 120, g: 120, b: 120 }) > luminance({ r: 60, g: 60, b: 60 }));
  // Green carries most of the weight — a check that the coefficients are the
  // sRGB ones and not three equal thirds.
  assert.ok(luminance({ r: 0, g: 255, b: 0 }) > luminance({ r: 255, g: 0, b: 0 }));
  assert.ok(luminance({ r: 255, g: 0, b: 0 }) > luminance({ r: 0, g: 0, b: 255 }));
});

test('parseColor reads both rgb() and rgba(), and refuses anything else', () => {
  assert.deepEqual(parseColor('rgb(12, 15, 19)'), { r: 12, g: 15, b: 19, a: 1 });
  assert.deepEqual(parseColor('rgba(12, 15, 19, 0.5)'), { r: 12, g: 15, b: 19, a: 0.5 });
  assert.equal(parseColor('transparent'), null);
  assert.equal(parseColor('#0C0F13'), null, 'getComputedStyle never returns hex, so hex is not accepted');
  assert.equal(parseColor(null), null);
});

test('composite flattens a translucent foreground onto its background', () => {
  const out = composite({ r: 255, g: 255, b: 255, a: 0.5 }, { r: 0, g: 0, b: 0, a: 1 });
  assert.deepEqual(out, { r: 127.5, g: 127.5, b: 127.5, a: 1 });
  // Fully opaque foreground wins outright.
  assert.deepEqual(composite({ r: 10, g: 20, b: 30, a: 1 }, { r: 0, g: 0, b: 0, a: 1 }),
    { r: 10, g: 20, b: 30, a: 1 });
});

test('the large-text threshold is WCAG\'s, both halves of it', () => {
  assert.equal(isLargeText(24, 400), true);
  assert.equal(isLargeText(23.9, 400), false);
  assert.equal(isLargeText(19, 700), true, '>=18.66px at >=700 is large');
  assert.equal(isLargeText(19, 600), false, '…but not at 600');
  assert.equal(isLargeText(18, 700), false, '…and not below 18.66px');
  assert.equal(requiredRatio(14, 400), AA_NORMAL);
  assert.equal(requiredRatio(30, 400), AA_LARGE);
  assert.ok(AA_NORMAL > AA_LARGE, 'small text must demand MORE contrast, not less');
});

test('the stranded-light-surface rule catches a panel and spares a knob', () => {
  const panel = { backgroundColor: 'rgb(251, 252, 253)', width: 300, height: 120, borderRadius: '8px', classList: ['card'] };
  assert.equal(isStrandedLightSurface(panel), true);
  // Dark surfaces are the point of dark mode.
  assert.equal(isStrandedLightSurface({ ...panel, backgroundColor: 'rgb(23, 27, 33)' }), false);
  // Translucent overlays are not stranded surfaces.
  assert.equal(isStrandedLightSurface({ ...panel, backgroundColor: 'rgba(251, 252, 253, 0.4)' }), false);
  // A switch knob and a round avatar are legitimately light.
  assert.equal(isStrandedLightSurface({ ...panel, classList: ['switch'] }), false);
  assert.equal(isStrandedLightSurface({ ...panel, borderRadius: '50%' }), false);
  // Too small to read as a panel.
  assert.equal(isStrandedLightSurface({ ...panel, width: 10, height: 4 }), false);
});

// --------------------------------------------------------------- verdicts

test('evaluateRoute reports each measured problem as its own finding', () => {
  const findings = evaluateRoute({
    route: 'jobs',
    theme: 'dark',
    page: {
      pageTextLen: 500,
      overflowPx: 14,
      contrast: [{ sel: 'span.t-meta', text: 'polled', ratio: 3.1, bg: '12,15,19', need: 4.5 }],
      stranded: [{ sel: 'div.card', bg: 'rgb(251,252,253)', w: 300, h: 120 }],
      unnamedIconButtons: ['button.iconbtn'],
    },
  });
  assert.deepEqual(findings.map((f) => f.kind).sort(),
    ['contrast', 'overflow', 'stranded_surface', 'unnamed_iconbtn']);
  for (const f of findings) {
    assert.equal(f.route, 'jobs');
    assert.equal(f.theme, 'dark');
    assert.ok(f.detail, 'every finding says what is wrong');
  }
});

test('evaluateRoute fails a route that presents an (almost) empty page', () => {
  // The check claude-scheduler-7j2 asked this gate to carry, so that defect
  // cannot recur on any of the pages it was never found on.
  const short = evaluateRoute({ route: 'runs', theme: 'dark', page: { pageTextLen: 0, contrast: [], stranded: [] } });
  assert.equal(short[0].kind, 'stranded_page');
  // A heading alone is still a stranded page.
  const headingOnly = evaluateRoute({ route: 'runs', theme: 'dark', page: { pageTextLen: 4, contrast: [], stranded: [] } });
  assert.equal(headingOnly[0].kind, 'stranded_page');
  // A real page passes.
  const ok = evaluateRoute({ route: 'runs', theme: 'dark', page: { pageTextLen: MIN_PAGE_TEXT_LEN + 1, contrast: [], stranded: [] } });
  assert.deepEqual(ok, []);
});

test('evaluateRoute fails a route whose content is the PREVIOUS route left up (claude-scheduler-7l3)', () => {
  // The shape the plain-length check is blind to: the route returned before
  // its clear(page) call, so #v2-page still shows the last route's content —
  // plenty of text, but none of it belongs to this route. The driver stamps a
  // sentinel child before navigating; if it is still there after settling,
  // nothing cleared the page.
  const stale = evaluateRoute({
    route: 'graph', theme: 'dark',
    page: { pageTextLen: 500, contrast: [], stranded: [], sentinelSurvived: true },
  });
  assert.equal(stale.length, 1);
  assert.equal(stale[0].kind, 'stranded_page');
  assert.match(stale[0].detail, /never cleared/);

  // The OTHER mutation shape (clear(page), then return) must stay caught by
  // the existing length check and must NOT also trip this one — clear()
  // removes the sentinel along with everything else, so sentinelSurvived is
  // false, and only the pre-existing finding should fire.
  const blank = evaluateRoute({
    route: 'graph', theme: 'dark',
    page: { pageTextLen: 0, contrast: [], stranded: [], sentinelSurvived: false },
  });
  assert.equal(blank.length, 1);
  assert.equal(blank[0].kind, 'stranded_page');
  assert.match(blank[0].detail, /claude-scheduler-7j2/);

  // A route that rendered correctly clears the sentinel AND has real content:
  // clean either way.
  const ok = evaluateRoute({
    route: 'graph', theme: 'dark',
    page: { pageTextLen: 500, contrast: [], stranded: [], sentinelSurvived: false },
  });
  assert.deepEqual(ok, []);
});

test('evaluateRoute treats a probe that returned nothing as a failure, not a pass', () => {
  // The precise shape of "the gate did not actually run". Returning [] here
  // would report a clean route the walk never measured.
  const findings = evaluateRoute({ route: 'settings', theme: 'light', page: null });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kind, 'probe_failed');
});

test('summarise fails on any console error or failed request', () => {
  assert.equal(summarise({}).ok, true);
  assert.equal(summarise({ consoleErrors: ['TypeError: x is not a function'] }).ok, false);
  assert.equal(summarise({ requestFailures: ['500 /api/jobs'] }).ok, false);
  assert.equal(summarise({ routeFindings: [{ kind: 'contrast' }] }).ok, false);
  const v = summarise({ routeFindings: [{ kind: 'contrast' }, { kind: 'contrast' }], consoleErrors: ['boom'] });
  assert.deepEqual(v.byKind, { contrast: 2, console_error: 1 });
});

test('the allow-lists are EMPTY, and nothing common slips through them', () => {
  // The gate's strength is that it has no exceptions. /favicon.ico used to be
  // the one entry; that bug (claude-scheduler-0ez) was fixed instead, by
  // declaring <link rel="icon"> so the browser never asks.
  assert.deepEqual(ALLOWED_CONSOLE, []);
  assert.deepEqual(ALLOWED_REQUEST_FAILURES, []);
  for (const noise of [
    'Failed to load resource: 404 http://x/favicon.ico',
    'TypeError: cannot read properties of null',
    '500 /api/jobs',
    'Refused to apply style from http://x/v2/assets/system.css',
  ]) {
    assert.equal(isAllowedConsole(noise), false, `"${noise}" must not be waved through`);
    assert.equal(isAllowedRequestFailure(noise), false);
  }
});

test('v2 declares a favicon, so /favicon.ico is never requested', () => {
  // The fix behind the empty allow-list, pinned so a later edit to the head
  // cannot quietly reintroduce the 404 the walk would then fail on.
  const [f, icon] = ['public/v2/index.html', 'public/v2/assets/favicon.svg'];
  const href = '/' + icon.replace(/^public\//, '');
  assert.ok(read(f).includes(`<link rel="icon" href="${href}"`), `${f} does not declare ${href}`);
  assert.match(read(icon), /^<svg /, `${icon} must exist`);
});

// ------------------------------------------------------------- route list

test('the walk covers every route main.js registers', () => {
  // A route left out of the walk is a route with no gate. Read back from
  // main.js rather than retyped, so adding a ninth route without adding it
  // here goes red.
  const registered = [...read('public/v2/main.js').matchAll(/registerRoute\('([a-z]+)'/g)].map((m) => m[1]);
  assert.ok(registered.length >= 8, `expected main.js to register routes, found ${registered.length}`);
  assert.deepEqual(V2_ROUTES.map((r) => r.name).sort(), registered.sort());
});

test('a deep-link route with no id is SKIPPED, never silently passed', () => {
  const project = V2_ROUTES.find((r) => r.name === 'project');
  const session = V2_ROUTES.find((r) => r.name === 'session');
  assert.equal(isWalkable(project, {}), false);
  assert.equal(isWalkable(project, { projectId: 'p1' }), true);
  assert.equal(isWalkable(session, { projectId: 'p1' }), false);
  assert.equal(isWalkable(session, { sessionId: 's1' }), true);
  // A plain route is always walkable.
  assert.equal(isWalkable(V2_ROUTES.find((r) => r.name === 'jobs'), {}), true);
});

test('resolveHash fills and escapes the ids', () => {
  assert.equal(resolveHash('#project?id=:projectId', { projectId: 'a b/c' }), '#project?id=a%20b%2Fc');
  assert.equal(resolveHash('#jobs', {}), '#jobs');
});

// ----------------------------------------------------- driver source gates

test('the driver never points the walk at the owner\'s daemon by default', () => {
  // 43400 is a foreground process the owner runs, holding their real jobs. A
  // gate that needs it running cannot run on a clean checkout, and one that
  // writes to it is worse.
  const src = read('tools/qa/v2-route-walk.mjs');
  // Allocated (tools/qa/sandbox-port.mjs, claude-scheduler-9u2): 43410, or a worktree run's block.
  assert.match(src, /const PORT = qaPort\('route-walk'/, 'the walk uses the allocated QA slot');
  assert.match(src, /await assertPortFree\(PORT\)/, 'a busy port is a refusal');
  assert.match(src, /waitForOwnSandbox\(\{ child: server, dataDir/, 'readiness is ITS sandbox, not any 200');
  const stripped = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!/43400/.test(stripped), 'the driver must not reference the owner\'s port outside comments');
  // …and it isolates its data.
  assert.match(src, /CS_DATA: dataDir/);
  assert.match(src, /mkdtemp/);
});

test('the driver injects the tested thresholds into the probe rather than retyping them', () => {
  // The whole reason the rules were extracted: a probe with its own copy of
  // 4.5 is a probe these tests do not actually cover.
  const src = read('tools/qa/v2-route-walk.mjs');
  assert.match(src, /T\.aaNormal/);
  assert.match(src, /T\.strandedLum/);
  const probe = /function probeSource\([\s\S]*?\n\}/.exec(src)[0];
  for (const literal of ['4.5', '0.75', '18.66']) {
    assert.ok(!probe.includes(literal), `the probe hard-codes ${literal} instead of taking it from audit-rules.mjs`);
  }
});

test('the gate exits non-zero when it finds something', () => {
  // A gate that reports findings and exits 0 is decorative.
  const src = read('tools/qa/v2-route-walk.mjs');
  assert.match(src, /return verdict\.ok \? 0 : 1;/);
  assert.match(src, /process\.exitCode = await main\(\)/);
});

// claude-scheduler-5v2.4: the appbar overflowed at 760px for weeks because the
// walk only ever ran at 1512. The narrow widths are part of the gate.
test('the walk covers the narrow widths the appbar must fit', () => {
  for (const w of [1024, 760]) assert.ok(WALK_WIDTHS.includes(w), `walk must measure at ${w}px`);
});

test('an overflow finding names the elements sticking out, so the fix knows where to look', () => {
  const [f] = evaluateRoute({
    route: 'overview@760', theme: 'dark',
    page: { pageTextLen: 500, overflowPx: 562, wide: [{ sel: 'div.uchips', w: 300, over: 400 }, { sel: 'div.segs', w: 210, over: 162 }] },
  }).filter((x) => x.kind === 'overflow');
  assert.match(f.detail, /562px/);
  assert.match(f.detail, /div\.uchips \(300px wide, 400px past the edge\).*div\.segs \(210px wide, 162px past the edge\)/);
});

// ------------------------------------------------------- /v3 (claude-scheduler-6ei.17)

test('the v3 walk covers every page, and every page that can have something open', () => {
  const pages = [...read('public/v3/chrome.js').matchAll(/\['(\w+)', '[A-Z]\w+'\]/g)].map((m) => m[1]);
  assert.equal(pages.length, 6, 'the pages were read from PAGES');
  const pageOf = (r) => /^#(\w+)/.exec(r.hash)[1];
  assert.deepEqual([...new Set(V3_ROUTES.map(pageOf))].sort(), [...pages].sort());
  // A page that takes an id draws a second page beside its list: that one needs a walk too.
  const withId = readdirSync(join(ROOT, 'public/v3/pages')).filter((n) => /export default function \w+\(\{ id\b/.test(read(`public/v3/pages/${n}`))).map((n) => n.slice(0, -3));
  assert.ok(withId.length >= 4, withId.join(', '));
  assert.deepEqual([...new Set(V3_ROUTES.filter((r) => /:\w+Id/.test(r.hash)).map(pageOf))].sort(), withId.sort());
  assert.equal(new Set(V3_ROUTES.map((r) => r.name)).size, V3_ROUTES.length, 'the names are the names of the shots');
});

test('a v3 address gets each of its ids, and without them it is skipped', () => {
  const ids = { projectId: 'a b/c', sessionId: 's', jobId: 'j', runId: 'r' };
  for (const route of V3_ROUTES) {
    assert.doesNotMatch(resolveHash(route.hash, ids), /:\w/, route.name);
    assert.equal(isWalkable(route, ids), true);
    assert.equal(isWalkable(route, {}), !route.hash.includes(':'), route.name);
  }
  assert.equal(resolveHash('#projects/:projectId?show=graph', ids), '#projects/a%20b%2Fc?show=graph');
});

test('--ui takes v2 or v3 and nothing else', () => {
  assert.equal(uiOf('v3'), 'v3');
  for (const wrong of ['v4', '', undefined, 'toString']) assert.throws(() => uiOf(wrong), /--ui must be one of v2, v3/);
  assert.equal(WALKS.v2.routes, V2_ROUTES);
  assert.equal(WALKS.v3.routes, V3_ROUTES);
  const { scripts } = JSON.parse(read('package.json'));
  assert.equal(scripts['qa:v3'], `${scripts['qa:v2']} --ui v3`);
  assert.equal(scripts['qa:v3:interactions'], `${scripts['qa:v2:interactions']} --ui v3`);
});

test('a page that still shows its loading shapes is not clean', () => {
  const page = { host: '#page', pageTextLen: 500, contrast: [], stranded: [], loading: true };
  const found = evaluateRoute({ route: 'runs', theme: 'dark', page });
  assert.deepEqual(found.map((f) => f.kind), ['stranded_page']);
  assert.match(found[0].detail, /^#page still shows its loading shapes/);
  assert.deepEqual(evaluateRoute({ route: 'runs', theme: 'dark', page: { ...page, loading: false } }), []);
});

test('the driver walks the UI it was asked for, at the same widths and in both themes', () => {
  const src = read('tools/qa/v2-route-walk.mjs');
  assert.match(src, /const ui = WALKS\[opts\.ui\]/);
  assert.match(src, /for \(const route of ui\.routes\)/);
  assert.match(src, /ui: 'v2' \}/, 'without --ui it is v2, as before');
  assert.match(src, /\['dark', 'light'\]\.map/);
  assert.match(src, /last && !measured\.loading\) return measured/, 'it waits until the page was read');
  // What differs comes from WALKS: an address of v2 in the code would be walked with --ui v3 too.
  assert.doesNotMatch(src.replace(/^\s*\/\/.*$/gm, ''), /#v2-page|\/v2\/|V2_ROUTES/);
});

test('each v3 address, as it is walked, clears what the page before left', async () => {
  // The sentinel is only honest when a page that is fine removes it. The real main.js, with
  // a LaunchBox that refuses everything: the frame of a page must not need an answer.
  const dom = new JSDOM(read('public/v3/index.html'), { url: 'http://127.0.0.1:43410/v3', pretendToBeVisual: true });
  const before = { fetch: globalThis.fetch, setInterval: globalThis.setInterval };
  globalThis.window = dom.window;
  for (const k of ['document', 'location', 'history', 'localStorage', 'MutationObserver', 'getComputedStyle']) globalThis[k] = dom.window[k];
  const timers = [];
  globalThis.setInterval = (...args) => { const id = before.setInterval(...args); timers.push(id); return id; };
  globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '{"error":"no"}' });
  const settle = () => new Promise((r) => setTimeout(r, 15));
  const host = document.querySelector(WALKS.v3.host);
  try {
    await import('../public/v3/main.js');
    await settle();
    const ids = { projectId: 'p', sessionId: 's', jobId: 'j', runId: 'r' };
    for (const route of V3_ROUTES) {
      location.hash = route.from;
      await settle();
      const mark = document.createElement('div');
      mark.setAttribute(SENTINEL_ATTR, route.name);
      host.append(mark);
      location.hash = resolveHash(route.hash, ids);
      await settle();
      assert.equal(host.querySelector(`[${SENTINEL_ATTR}]`), null, `${route.name}: coming from ${route.from} the page was not cleared`);
      assert.ok(host.textContent.trim(), `${route.name} drew something`);
    }
  } finally {
    for (const id of timers) clearInterval(id);
    Object.assign(globalThis, before);
  }
});
