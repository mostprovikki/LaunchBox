import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { getSetting, insertUsageSnapshot, latestUsageSnapshot, pruneUsageSnapshots } from './db.js';

export const POLL_FLOOR_SEC = 60;
export const DEFAULT_POLL_SEC = 180;
export const USAGE_SHOW_MODES = ['banner', 'compact', 'off'];
// Display-only severity thresholds for the usage strip. Deliberately *not* the
// budget guard's `reserveFiveHourPct`/`reserveWeeklyPct`, which decide whether a
// run fires: colouring a meter red and refusing to launch are different
// judgements, and tying them would mean a cosmetic tweak changing what runs.
// Kept as a validated pair (crit > warn) so the warn band can't become dead.
export const DEFAULT_WARN_PCT = 75;
export const DEFAULT_CRIT_PCT = 85;
const PROBE_TIMEOUT_MS = 60_000;
const BACKOFF_MAX_MS = 15 * 60_000;
const KEEP_SNAPSHOTS = 2000;

// The numeric part of a snapshot: `{window: percent}`, skipping windows that
// report no percent. This is all a delta can be computed from.
export function usagePercents(snapshot) {
  const out = {};
  for (const [w, v] of Object.entries(snapshot?.windows ?? {})) {
    if (typeof v?.percent === 'number') out[w] = v.percent;
  }
  return out;
}

// Signature of everything a consumer would re-plan on: percents, reset times,
// and whether usage is legible at all. Used to suppress no-op `usage` events so
// M2 doesn't re-arm timers every poll.
function signature(s) {
  if (!s) return '';
  const w = Object.entries(s.windows ?? {}).sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v.percent}@${v.resetsAt}`);
  const b = (s.buckets ?? []).map((x) => `${x.kind}/${x.scopeModel}:${x.percent}/${x.severity}@${x.resetsAt}${x.isActive ? '!' : ''}`);
  return `${s.ok ? 1 : 0}${s.available ? 1 : 0}|${w.join(',')}|${b.join(',')}`;
}

const emptySnapshot = (capturedAt) => ({
  capturedAt, checkedAt: capturedAt, ok: false, error: null, stale: true,
  available: false, subscriptionType: null, windows: {}, buckets: [],
});

// Asks the agent for its usage on a timer, so the daemon always knows the real limit state, records
// every result (failures included), and emits on change.
//
// **Fails open by construction.** A broken probe leaves the last good snapshot
// in place marked stale and never throws at a caller; nothing here can block a
// run or suppress a fire. Every consumer must read "unknown" as "allowed".
export function createUsageMonitor({
  db,
  spawnFn = spawn,
  // The agent whose limits these are (lib/agents.js): its program, and how it is asked.
  agent,
  getProgram = () => getSetting(db, agent.program.key, agent.program.fallback),
  intervalMs = null,
  now = () => Date.now(),
  pollFloorMs = POLL_FLOOR_SEC * 1000,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
} = {}) {
  const events = new EventEmitter();
  let last = null;
  let timer = null;
  let inFlight = null;
  let stopped = true;
  let failures = 0;
  let reqId = 0;
  let nextAt = null;
  let emitted = '';

  // Survive a daemon restart with something to show: the newest recorded good
  // snapshot, marked stale until the first probe of this process lands.
  try {
    const seed = latestUsageSnapshot(db, { okOnly: true });
    if (seed) last = { ...seed, checkedAt: seed.capturedAt, ok: false, stale: true, error: null };
  } catch {}

  // The setting is authoritative and editable at runtime; an explicit
  // `intervalMs` (tests, embedding) overrides it. Floored either way — the
  // ceiling on how often we may ask is not the caller's to raise.
  function pollMs() {
    if (intervalMs != null) return Math.max(pollFloorMs, intervalMs);
    const sec = Number(getSetting(db, 'usagePollSec', DEFAULT_POLL_SEC));
    return Math.max(pollFloorMs, (Number.isFinite(sec) && sec > 0 ? sec : DEFAULT_POLL_SEC) * 1000);
  }

  const delayMs = () => (failures ? Math.min(pollMs() * 2 ** failures, BACKOFF_MAX_MS) : pollMs());

  const decorate = (s) => (s ? {
    ...s,
    pollSec: Math.round(pollMs() / 1000),
    nextPollAt: nextAt ? new Date(nextAt).toISOString() : null,
  } : null);

  function record(snap) {
    try {
      insertUsageSnapshot(db, snap);
      pruneUsageSnapshots(db, KEEP_SNAPSHOTS);
    } catch {
      // Losing a history row is not worth failing a poll over.
    }
  }

  function publish(snap) {
    last = snap;
    const sig = signature(snap);
    if (sig === emitted) return;
    emitted = sig;
    events.emit('usage', decorate(snap));
  }

  async function tick() {
    const at = new Date(now()).toISOString();
    try {
      const reading = await agent.readUsage({
        spawnFn, cmd: getProgram() || agent.program.fallback, requestId: ++reqId, timeoutMs: probeTimeoutMs,
      });
      failures = 0;
      const snap = { capturedAt: at, checkedAt: at, ok: true, error: null, stale: false, ...reading };
      record(snap);
      publish(snap);
    } catch (err) {
      failures++;
      const msg = err?.message ?? String(err);
      // The row records the failure itself — a gap in the good series is the
      // signal that monitoring broke. What we keep *serving* is the last good
      // reading, because stale truth beats no truth for a fail-open consumer.
      record({ capturedAt: at, ok: false, error: msg, available: false, subscriptionType: null, windows: {}, buckets: [] });
      publish({ ...(last ?? emptySnapshot(at)), checkedAt: at, ok: false, stale: true, error: msg });
    }
    return decorate(last);
  }

  // A refresh landing on top of a scheduled poll joins it instead of spawning a
  // second probe. `coalesce: false` opts out: a caller measuring what just
  // happened (per-run calibration) must not be handed a probe that started
  // before it asked, so it waits its turn and then probes for itself.
  function refresh({ coalesce = true } = {}) {
    if (inFlight) return coalesce ? inFlight : inFlight.then(() => refresh({ coalesce: false }));
    inFlight = tick().finally(() => { inFlight = null; });
    return inFlight;
  }

  function schedule() {
    clearTimeout(timer);
    timer = null;
    if (stopped) return;
    const ms = delayMs();
    nextAt = now() + ms;
    timer = setTimeout(cycle, ms);
    timer.unref?.();
  }

  async function cycle() {
    await refresh();
    schedule();
  }

  function start({ immediate = true } = {}) {
    if (!stopped) return status();
    stopped = false;
    if (immediate) cycle();
    else schedule();
    return status();
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    timer = null;
    nextAt = null;
  }

  const snapshot = () => decorate(last);
  const window = (name) => last?.windows?.[name] ?? null;

  function status() {
    return {
      running: !stopped,
      pollSec: Math.round(pollMs() / 1000),
      nextPollAt: nextAt ? new Date(nextAt).toISOString() : null,
      failures,
      ok: last?.ok ?? null,
      stale: last?.stale ?? null,
      available: last?.available ?? null,
      error: last?.error ?? null,
    };
  }

  return { start, stop, snapshot, window, refresh, events, status };
}
