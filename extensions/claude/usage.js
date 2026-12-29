// How much of the account's limits is used, as Claude Code reports it. The monitor that asks on a
// timer and keeps the answers is lib/usage.js; this file is only Claude's way of answering.

// Flatten a `get_usage` payload into the snapshot shape.
//
// `rate_limits` is an open map: alongside five_hour/seven_day it carries a
// rotating set of codename buckets (`tangelo`, `nimbus_quill`, …), almost all
// null for any given account, plus fixed non-window members (extra_usage,
// spend, limits[], model_scoped[]). Rather than name the windows we want — and
// silently miss whichever bucket ships next — admit any non-array object that
// exposes a numeric `utilization` or a `resets_at`. On this account that rule
// yields exactly five_hour and seven_day: the null codenames aren't objects,
// extra_usage's utilization is null with no resets_at, spend reports `percent`
// under a different name, and the two arrays are excluded by shape.
export function flattenUsage(payload) {
  const rl = payload?.rate_limits;
  const available = payload?.rate_limits_available === true && !!rl && typeof rl === 'object';

  const windows = {};
  if (available) {
    for (const [key, v] of Object.entries(rl)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const percent = typeof v.utilization === 'number' ? v.utilization : null;
      const resetsAt = typeof v.resets_at === 'string' ? v.resets_at : null;
      if (percent === null && resetsAt === null) continue;
      windows[key] = { percent, resetsAt };
    }
  }

  const buckets = available && Array.isArray(rl.limits)
    ? rl.limits.filter((b) => b && typeof b === 'object').map((b) => ({
      kind: b.kind ?? null,
      group: b.group ?? null,
      percent: typeof b.percent === 'number' ? b.percent : null,
      severity: b.severity ?? 'normal',
      resetsAt: typeof b.resets_at === 'string' ? b.resets_at : null,
      scopeModel: b.scope?.model?.display_name ?? null,
      isActive: !!b.is_active,
    }))
    : [];

  return { available, subscriptionType: payload?.subscription_type ?? null, windows, buckets };
}

// First complete `control_response` line in the buffer, or undefined if the
// answer hasn't arrived yet. Everything else on stdout (init events, log noise,
// non-JSON) is ignored rather than treated as an error: the CLI is free to emit
// whatever it likes around the reply we asked for.
function firstControlResponse(buffer) {
  const lines = buffer.split('\n');
  lines.pop(); // trailing fragment — may still be mid-line
  for (const line of lines) {
    if (!line.trim().startsWith('{')) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (obj?.type === 'control_response' && obj.response) return obj.response;
  }
  return undefined;
}

// One `get_usage` probe. A stdin control request is the only supported way to
// ask the CLI what the account's limits are; it costs $0 and takes no model
// turn, and the child is killed the moment it answers rather than waited on.
function runProbe({ spawnFn, cmd, requestId, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawnFn(cmd, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }

    let out = '';
    let err = '';
    let done = false;
    const settle = (fn, arg) => {
      if (done) return;
      done = true;
      clearTimeout(watchdog);
      fn(arg);
    };

    // A hung probe must not pin a poll slot forever — SIGKILL, not SIGTERM,
    // because a wedged child is exactly the one that ignores a polite signal.
    // Settle before killing, here and below: the kill makes the child exit
    // non-zero, and a `close` handler that could still win the race would throw
    // away an answer we already have.
    const watchdog = setTimeout(() => {
      settle(reject, new Error(`probe timed out after ${timeoutMs}ms`));
      try { child.kill('SIGKILL'); } catch {}
    }, timeoutMs);
    watchdog.unref?.();

    child.stdout.on('data', (d) => {
      out += d;
      const response = firstControlResponse(out);
      if (response !== undefined) {
        settle(resolve, response);
        try { child.kill('SIGTERM'); } catch {}
      }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => settle(reject, e));
    child.on('close', (code) => {
      const tail = err.trim().split('\n').slice(-1)[0] ?? '';
      settle(reject, new Error(`probe exited ${code} without a usage response${tail ? `: ${tail}` : ''}`));
    });

    try {
      child.stdin.write(JSON.stringify({
        type: 'control_request',
        request_id: String(requestId),
        request: { subtype: 'get_usage' },
      }) + '\n');
      child.stdin.end();
    } catch (e) {
      settle(reject, e);
    }
  });
}

/** One reading, in the shape every agent answers with: {available, subscriptionType, windows, buckets}. */
export async function readUsage({ spawnFn, cmd, requestId, timeoutMs }) {
  const response = await runProbe({ spawnFn, cmd, requestId, timeoutMs });
  if (response.subtype && response.subtype !== 'success') {
    throw new Error(response.error?.message ?? `control_response ${response.subtype}`);
  }
  return flattenUsage(response.response);
}
