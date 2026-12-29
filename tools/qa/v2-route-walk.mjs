#!/usr/bin/env node
// The /v2 route-walk gate (claude-scheduler-btv.13 / E1).
//
//   npm run qa:v2                 # boot an isolated instance, walk, exit non-zero on findings
//   npm run qa:v2 -- --keep       # leave the sandbox up afterwards
//   npm run qa:v2 -- --shots DIR  # also save a PNG per route, theme and width
//   npm run qa:v2 -- --url URL    # walk an instance that is ALREADY running
//   npm run qa:v2 -- --json FILE  # also write the findings as JSON
//   npm run qa:v3                 # the same walk over /v3 (this file with --ui v3)
//
// Walks every route main.js registers, in BOTH themes, and checks four things
// per route — WCAG AA contrast, light surfaces stranded in dark mode,
// horizontal overflow, and that no route presents an empty #v2-page — plus
// console errors and failed requests across the whole walk.
//
// The rules live in tools/qa/audit-rules.mjs so they can be unit tested and
// mutation-checked without a browser (tests/qa-route-walk.test.js). This file
// is only the driver: boot, drive, collect, report.
//
// TWO DELIBERATE DEPARTURES FROM THE BEAD'S WORDING, both recorded here rather
// than silently taken:
//
//  1. The bead says "against http://127.0.0.1:43400/v2" — the OWNER'S daemon.
//     This boots its OWN instance on 43410 (the allocated QA slot in
//     ~/.claude/ports.json; a worktree run's +50+10k block — sandbox-port.mjs) with a throwaway CS_DATA instead. 43400 is a
//     foreground process the owner runs, it holds their real jobs, and a gate
//     that needs it running is a gate that cannot run in CI or on a clean
//     checkout. `--url` still allows pointing at a live instance deliberately.
//  2. redesign/qa/audit.mjs, which this ports, requires playwright-core through
//     a hard-coded path into another project's node_modules. This uses the
//     repo's own dependency-free CDP client instead.

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, chmod, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { launchBrowser, sleep } from '../screenshots/cdp.mjs';
import { Api, buildFixtureRepos, buildFixtureSessions, waitFor } from '../screenshots/seed.mjs';
import { qaPort, assertPortFree, waitForOwnSandbox } from './sandbox-port.mjs';
import {
  WALKS, uiOf, resolveHash, isWalkable, evaluateRoute, summarise,
  AA_NORMAL, AA_LARGE, LARGE_PX, LARGE_BOLD_PX, LARGE_BOLD_WEIGHT,
  STRANDED_MIN_ALPHA, STRANDED_MIN_LUM, STRANDED_MIN_W, STRANDED_MIN_H,
  MIN_PAGE_TEXT_LEN, SENTINEL_ATTR, WALK_WIDTHS,
} from './audit-rules.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const PORT = qaPort('route-walk', { repo: REPO }); // tools/qa/sandbox-port.mjs: 43410-12, or a worktree's +50+10k block

const log = (m) => process.stdout.write(m + '\n');

function parseArgs(argv) {
  const opts = { keep: false, url: null, json: null, headful: false, shots: null, ui: 'v2' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--keep') opts.keep = true;
    else if (a === '--headful') opts.headful = true;
    else if (a === '--url') opts.url = argv[++i];
    else if (a === '--json') opts.json = argv[++i];
    else if (a === '--shots') opts.shots = argv[++i];
    else if (a === '--ui') opts.ui = uiOf(argv[++i]);
    else if (a === '-h' || a === '--help') opts.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

// The in-page probe. Ported from redesign/qa/audit.mjs's AUDIT_SRC, with the
// thresholds injected from audit-rules.mjs rather than retyped — so the tested
// rule and the measured rule cannot drift.
// How long a route may take to fill before we measure it anyway. The project
// detail page makes a BLOCKING `bd ready` call, whose cost is the fixture
// repo's, not ours — so no fixed number is right on every machine.
const SETTLE_CAP_MS = 30_000;
const SETTLE_STEP_MS = 300;

// Measure the route once it has stopped filling, not once a stopwatch says so.
//
// This replaced `await sleep(route.name === 'project' ? 4500 : 1800)`
// (claude-scheduler-9xv). 4500ms was long enough for `bd ready` on the
// author's machine and not on the next one, so the walk measured a page
// mid-fill and reported `stranded_page` on a page that renders correctly.
// A presence assertion behind a fixed sleep measures load, not the product —
// the same defect claude-scheduler-2wf fixed in tests/pause.test.js.
//
// It must NOT become a gate that can only pass. A genuinely stranded page
// never reaches the threshold, so it burns the whole cap and is then measured
// and reported exactly as before — slower when broken, correct either way.
// The cap is what stops that being a hang.
async function settleAndMeasure(page, probe) {
  const deadline = Date.now() + SETTLE_CAP_MS;
  let last = -1;
  let measured = await page.eval(new Function(`return ${probe}`));
  while (Date.now() < deadline) {
    const len = measured?.pageTextLen ?? 0;
    // Two consecutive equal readings at or above the threshold: the route has
    // filled and stopped changing. Equality alone is not enough — a page that
    // has not started filling is also "unchanged".
    if (len >= MIN_PAGE_TEXT_LEN && len === last && !measured.loading) return measured;
    last = len;
    await sleep(SETTLE_STEP_MS);
    measured = await page.eval(new Function(`return ${probe}`));
  }
  return measured; // never settled: report what is actually on screen
}

// Stamp a one-shot marker CHILD onto #v2-page, right before navigating to the
// route about to be walked. A route's page module clears #v2-page's children
// as its first act (public/v2/ui.js clear()) without replacing the element,
// so this marker survives a same-document hash navigation until the route's
// own clear(page) call removes it — see audit-rules.mjs's SENTINEL_ATTR.
async function stampSentinel(page, host, value) {
  await page.eval((sel, attr, val) => {
    const p = document.querySelector(sel);
    if (!p) return;
    const s = document.createElement('div');
    s.setAttribute(attr, val);
    s.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;';
    p.appendChild(s);
  }, host, SENTINEL_ATTR, value);
}

// True if the marker `stampSentinel` planted before this route navigated is
// STILL on the page — meaning #v2-page was never cleared, so whatever text is
// on screen belongs to the previous route, not this one.
async function sentinelSurvived(page, host, attr, value) {
  return page.eval((h, a, v) => !!document.querySelector(`${h} [${a}="${v}"]`), host, attr, value);
}

function probeSource(thresholds) {
  return `(() => {
  const T = ${JSON.stringify(thresholds)};
  const vis = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const cs = getComputedStyle(el);
    return cs.display !== 'none' && cs.visibility !== 'hidden' && parseFloat(cs.opacity) > 0.05;
  };
  const parse = (c) => {
    const m = String(c || '').match(/rgba?\\(([\\d.]+),\\s*([\\d.]+),\\s*([\\d.]+)(?:,\\s*([\\d.]+))?\\)/);
    return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] } : null;
  };
  const lum = ({ r, g, b }) => {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
  };
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const comp = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });
  const effBg = (el) => {
    let n = el; const stack = [];
    while (n && n !== document.documentElement) {
      const c = parse(getComputedStyle(n).backgroundColor);
      if (c && c.a > 0) { stack.push(c); if (c.a >= 1) break; }
      n = n.parentElement;
    }
    if (!stack.length || stack[stack.length - 1].a < 1) stack.push(parse(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 });
    let bg = stack.pop();
    while (stack.length) bg = comp(stack.pop(), bg);
    return bg;
  };
  const sel = (el) => {
    let s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    const cl = (el.className && typeof el.className === 'string') ? el.className.trim().split(/\\s+/).slice(0, 2) : [];
    if (cl.length) s += '.' + cl.join('.');
    return s;
  };

  const out = { contrast: [], stranded: [], unnamedIconButtons: [], overflowPx: 0, pageTextLen: 0 };
  const page = document.querySelector(T.host);
  out.host = T.host;
  out.loading = !!(T.loading && page && page.querySelector(T.loading));
  out.pageTextLen = ((page && page.innerText) || '').trim().length;
  out.overflowPx = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  if (out.overflowPx > 0) {
    // The culprits: elements past the right edge none of whose children are —
    // the deepest boxes that stick out, not every ancestor that contains one.
    const cw = document.documentElement.clientWidth;
    const past = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > cw + 0.5; };
    const culprits = [];
    for (const e of document.body.querySelectorAll('*')) {
      if (!past(e) || [...e.children].some(past)) continue;
      culprits.push({ sel: sel(e), w: Math.round(e.getBoundingClientRect().width), over: Math.round(e.getBoundingClientRect().right - cw) });
    }
    out.wide = culprits.sort((x, y) => y.over - x.over).slice(0, 5);
    if (!culprits.length) {
      // No box sticks out: a pseudo-element does — usually an opacity:0
      // [data-tip] tooltip, which still counts toward scrollWidth. Hide them
      // all, re-measure, and name the tooltip hosts nearest the right edge.
      const st = document.createElement('style');
      st.textContent = '[data-tip]::before, [data-tip]::after { display: none !important; }';
      document.head.appendChild(st);
      const without = document.documentElement.scrollWidth - cw;
      st.remove();
      if (without <= 0) {
        out.wide = [...document.querySelectorAll('[data-tip]')]
          .map((e) => ({ e, r: e.getBoundingClientRect() })).filter(({ r }) => r.width > 0)
          .sort((x, y) => y.r.right - x.r.right).slice(0, 3)
          .map(({ e, r }) => ({ sel: sel(e) + '::after (tooltip)', w: Math.round(r.width), over: Math.round(r.right - cw) }));
      }
    }
  }
  const isDark = document.documentElement.dataset.theme === 'dark';

  for (const b of document.querySelectorAll(T.iconButtons)) {
    if (!vis(b) || !b.checkVisibility()) continue; // inside a closed <details> it still has a box, but no text
    if (T.onlyWithoutText && (b.innerText || '').trim()) continue;
    if (!(b.getAttribute('aria-label') || '').trim()) out.unnamedIconButtons.push(sel(b));
  }

  const seen = new Set();
  for (const el of document.querySelectorAll('body *')) {
    if (!vis(el)) continue;
    if (el.closest('[aria-hidden="true"]')) continue;
    if (el.tagName === 'SVG' || el.closest('svg')) continue;
    const cs = getComputedStyle(el);

    if (isDark) {
      const bgc = parse(cs.backgroundColor);
      const r = el.getBoundingClientRect();
      if (bgc && bgc.a >= T.strandedAlpha && lum(bgc) > T.strandedLum
          && r.width > T.strandedW && r.height > T.strandedH
          && !el.classList.contains('switch') && cs.borderRadius !== '50%') {
        const k = 'st:' + sel(el);
        if (!seen.has(k)) { seen.add(k); out.stranded.push({ sel: sel(el), bg: cs.backgroundColor, w: Math.round(r.width), h: Math.round(r.height) }); }
      }
    }

    let hasText = false;
    for (const n of el.childNodes) if (n.nodeType === 3 && n.textContent.trim()) { hasText = true; break; }
    if (!hasText) continue;
    const fg0 = parse(cs.color); if (!fg0) continue;
    const bg = effBg(el);
    const fg = fg0.a < 1 ? comp(fg0, bg) : fg0;
    const rt = ratio(fg, bg);
    const px = parseFloat(cs.fontSize), w = parseInt(cs.fontWeight) || 400;
    const large = px >= T.largePx || (px >= T.largeBoldPx && w >= T.largeBoldWeight);
    const need = large ? T.aaLarge : T.aaNormal;
    if (rt < need) {
      const k = sel(el) + '|' + cs.color + '|' + Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b);
      if (!seen.has(k)) {
        seen.add(k);
        out.contrast.push({
          sel: sel(el), text: (el.textContent || '').trim().slice(0, 40),
          fg: cs.color, bg: Math.round(bg.r) + ',' + Math.round(bg.g) + ',' + Math.round(bg.b),
          ratio: Math.round(rt * 100) / 100, px, w, need,
        });
      }
    }
  }
  out.contrast.sort((a, b) => a.ratio - b.ratio);
  return out;
})()`;
}

const THRESHOLDS = {
  aaNormal: AA_NORMAL, aaLarge: AA_LARGE,
  largePx: LARGE_PX, largeBoldPx: LARGE_BOLD_PX, largeBoldWeight: LARGE_BOLD_WEIGHT,
  strandedAlpha: STRANDED_MIN_ALPHA, strandedLum: STRANDED_MIN_LUM,
  strandedW: STRANDED_MIN_W, strandedH: STRANDED_MIN_H,
};

// Every temp dir this run makes, removed in main()'s finally unless --keep —
// including a boot that dies half-way, which never returns a sandbox to tear down.
const made = [];

// Fills `sb` as it goes, so a boot that throws still leaves main() the server to kill.
async function bootSandbox(sb) {
  await assertPortFree(PORT); // before any sandbox is built, so a refusal leaves nothing behind
  const dataDir = await mkdtemp(join(tmpdir(), 'cs-qa-v2-'));
  made.push(dataDir);
  await mkdir(join(dataDir, 'bin'), { recursive: true });
  // Sandbox-only approval stub. Lives in the throwaway CS_DATA and is deleted
  // with it; it must never be copied into a real install — the real helper's
  // whole point is that it cannot be satisfied without a human.
  const helper = join(dataDir, 'bin', 'LaunchBox');
  await writeFile(helper, [
    '#!/bin/bash',
    'if [ "$1" = "--check" ]; then echo \'{"mode":"check","canEvaluate":true,"errorCode":0}\'; exit 0; fi',
    'echo \'{"mode":"auth","success":true,"errorCode":0}\'',
    'exit 0', '',
  ].join('\n'));
  await chmod(helper, 0o755);

  process.env.CS_DATA = dataDir;
  const { ensureDirs } = await import(`file://${join(REPO, 'lib/paths.js')}`);
  ensureDirs();
  // A sandbox starts with LaunchBox's limits approved, or its banner covers every page.
  const guard = await import(`file://${join(REPO, 'lib/guard-files.js')}`);
  guard.approveGuards(guard.guardStatus().digest);

  log('· planting session fixtures');
  const sessionsRoot = await buildFixtureSessions(log);
  made.push(sessionsRoot);

  log('· booting an isolated daemon on ' + PORT);
  const server = spawn(process.execPath, [join(REPO, 'server.js')], {
    cwd: REPO,
    env: { ...process.env, CS_DATA: dataDir, CS_PORT: String(PORT), CS_NO_NOTIFY: '1', CS_SESSIONS_ROOT: sessionsRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  sb.server = server;
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  server.on('exit', (c) => { if (c) log(`  server exited ${c}:\n${serverLog.slice(-1200)}`); });

  const baseUrl = `http://127.0.0.1:${PORT}`;
  // Its OWN sandbox, not any 200: the old probe attached to a concurrent run's server.
  await waitForOwnSandbox({ child: server, dataDir, port: PORT });
  const token = (await readFile(join(dataDir, 'token'), 'utf8')).trim();
  return Object.assign(sb, { dataDir, sessionsRoot, baseUrl, token });
}

// Enough real content that a route renders its populated state rather than its
// empty one — an empty page passes contrast trivially, which would make the
// whole walk vacuous.
async function seedForWalk(api) {
  const ids = {};
  try {
    const fixtureRoot = await buildFixtureRepos(log);
    made.push(fixtureRoot);
    ids.fixtureRoot = fixtureRoot;
    await api.put('/api/settings', { projectRoots: fixtureRoot });
    await api.post('/api/projects/discover', {});
    const { projects } = await api.get('/api/projects');
    if (projects[0]) {
      await api.put(`/api/projects/${projects[0].id}`, { state: 'active' });
      ids.projectId = projects[0].id;
    }
  } catch (err) {
    log(`  ! could not seed projects: ${err.message}`);
  }
  try {
    await api.post('/api/jobs', {
      name: 'QA walk job', type: 'command', cwd: REPO,
      schedule: { type: 'cron', expr: '0 3 * * *' }, params: { command: 'true' },
    });
    const job = (await api.get('/api/jobs')).jobs[0];
    if (job) {
      ids.jobId = job.id;
      ids.runId = (await api.post(`/api/jobs/${job.id}/run`, {}))?.id;
    }
  } catch (err) {
    log(`  ! could not seed a job: ${err.message}`);
  }
  try {
    await waitFor(async () => {
      const r = await api.get('/api/sessions?all=1').catch(() => null);
      return !!r?.sessions?.length;
    }, 20_000, 'the sessions index');
    const s = await api.get('/api/sessions?all=1');
    ids.sessionId = s.sessions[0]?.id;
  } catch {
    log('  ! no sessions indexed — the session route will be reported as skipped');
  }
  return ids;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    log('Usage: npm run qa:v2 (or qa:v3) -- [--url URL] [--json FILE] [--shots DIR] [--keep] [--headful]');
    return 0;
  }

  const ui = WALKS[opts.ui];
  let sandbox = null;
  let browser = null;
  const routeFindings = [];
  const consoleErrors = [];
  const requestFailures = [];
  const skipped = [];

  try {
    let baseUrl = opts.url;
    let api = null;
    if (!baseUrl) {
      sandbox = {};
      await bootSandbox(sandbox);
      baseUrl = sandbox.baseUrl;
      api = new Api(baseUrl, sandbox.token);
    } else {
      log(`· walking an instance that is already running: ${baseUrl}`);
      log('  (no seeding — the walk reports whatever that instance has)');
    }

    const ids = api ? await seedForWalk(api) : {};
    browser = await launchBrowser({ width: WALK_WIDTHS[0], height: 950, scale: 2, headful: opts.headful });
    const { page, conn } = browser;

    await conn.send('Runtime.enable');
    await conn.send('Log.enable');
    await conn.send('Network.enable');
    conn.onEvent((msg) => {
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        consoleErrors.push(msg.params.args.map((x) => x.value ?? x.description ?? '').join(' '));
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(msg.params.exceptionDetails?.exception?.description ?? 'uncaught exception');
      }
      if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') {
        // The `url` is appended because Chrome's own text for a failed
        // subresource is the generic "Failed to load resource: ... 404" with
        // no indication of WHAT failed. Without this the allow-list cannot
        // tell the known favicon 404 from a missing stylesheet, and the honest
        // options are both bad: broaden the pattern until it hides real
        // failures, or fail the walk on every run.
        consoleErrors.push([msg.params.entry.text, msg.params.entry.url].filter(Boolean).join(' '));
      }
      if (msg.method === 'Network.responseReceived' && msg.params.response.status >= 400) {
        requestFailures.push(`${msg.params.response.status} ${msg.params.response.url}`);
      }
    });

    if (sandbox) {
      await page.goto(`${baseUrl}${ui.base}#token=${sandbox.token}`);
      await sleep(900);
    } else {
      await page.goto(`${baseUrl}${ui.base}`);
      await sleep(900);
    }

    const probe = probeSource({ ...THRESHOLDS, host: ui.host, iconButtons: ui.iconButtons, onlyWithoutText: ui.onlyWithoutText, loading: ui.loading });
    const [fullWidth, ...narrow] = WALK_WIDTHS;
    const passes = [
      ...['dark', 'light'].map((theme) => ({ width: fullWidth, theme })),
      ...narrow.map((width) => ({ width, theme: 'dark' })),
    ];
    for (const { width, theme } of passes) {
      log(`\n· theme: ${theme} @ ${width}px`);
      await conn.send('Emulation.setDeviceMetricsOverride', { width, height: 950, deviceScaleFactor: 2, mobile: false });
      await page.eval((t) => { document.documentElement.setAttribute('data-theme', t); }, theme);
      for (const route of ui.routes) {
        const name = width === fullWidth ? route.name : `${route.name}@${width}`;
        if (!isWalkable(route, ids)) {
          skipped.push(`${name} (${theme}) — no id available to deep-link with`);
          log(`  – ${name}: skipped (no id)`);
          continue;
        }
        const sentinel = `${theme}:${name}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
        if (route.from) {
          // Stand on another page first, and let it draw: see V3_ROUTES.
          await page.goto(`${baseUrl}${ui.base}${route.from}`);
          await sleep(SETTLE_STEP_MS);
        }
        await stampSentinel(page, ui.host, sentinel);
        await page.goto(`${baseUrl}${ui.base}${resolveHash(route.hash, ids)}`);
        const measured = await settleAndMeasure(page, probe);
        const stale = await sentinelSurvived(page, ui.host, SENTINEL_ATTR, sentinel);
        if (opts.shots) {
          await mkdir(opts.shots, { recursive: true });
          await writeFile(join(opts.shots, `${route.name}-${theme}-${width}.png`), await page.screenshot());
        }
        const found = evaluateRoute({ route: name, theme, page: { ...measured, sentinelSurvived: stale } });
        routeFindings.push(...found);
        log(`  ${found.length ? '✗' : '✓'} ${name}${found.length ? ` — ${found.length} finding${found.length === 1 ? '' : 's'}` : ''}`);
        for (const f of found) log(`      ${f.kind}: ${f.detail}`);
      }
    }

    const verdict = summarise({ routeFindings, consoleErrors, requestFailures });
    log('');
    if (skipped.length) {
      // Reported loudly: a route the walk never visited is a route with no
      // gate, and silence about it is the "can mean didn't run" failure.
      log(`SKIPPED ${skipped.length} route-theme pair(s) — these were NOT checked:`);
      for (const s of skipped) log(`  – ${s}`);
      log('');
    }
    if (verdict.ok) {
      log(`${opts.ui} route walk clean — ${ui.routes.length} routes × 2 themes at ${WALK_WIDTHS[0]}px + dark at ${WALK_WIDTHS.slice(1).join(", ")}px, ${skipped.length} skipped`);
    } else {
      log(`${opts.ui} route walk FAILED — ${verdict.findings.length} finding(s): ${JSON.stringify(verdict.byKind)}`);
      for (const f of verdict.findings) log(`  [${f.route}/${f.theme}] ${f.kind}: ${f.detail}`);
    }
    if (opts.json) {
      await writeFile(opts.json, JSON.stringify({ ...verdict, skipped }, null, 2));
      log(`· findings written to ${opts.json}`);
    }
    return verdict.ok ? 0 : 1;
  } finally {
    if (!opts.keep) {
      try { await browser?.close(); } catch { /* already gone */ }
      if (sandbox) {
        try { sandbox.server.kill('SIGTERM'); } catch { /* already gone */ }
        await sleep(600);
        try { sandbox.server.kill('SIGKILL'); } catch { /* already gone */ }
        log('· sandbox torn down');
      }
      for (const d of made) await rm(d, { recursive: true, force: true }).catch(() => {});
    } else {
      log('· --keep: sandbox left running');
    }
  }
}

process.exitCode = await main();
