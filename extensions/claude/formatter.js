// Parses `claude -p --output-format stream-json --verbose` NDJSON into
// human-readable log lines + live progress. Tolerates partial chunks and
// non-JSON lines (passed through raw).

function short(s, n = 160) {
  s = String(s).replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

// Keep the end, not the beginning. Newlines survive: unlike `short`, this feeds
// something a human will read in full.
function tail(s, n) {
  return s.length > n ? '…' + s.slice(-n) : s;
}

const squash = (s) => String(s).replace(/\s+/g, ' ').trim();

// Lines that start with one of these belong to LaunchBox. Text from the run (agent text,
// passthrough lines) that starts with one is prefixed, so it cannot pass as ours.
// Leading whitespace and zero-width characters are ignored, so a marker cannot hide behind them.
const MARKER = /^[\s\u200b\u200c\u200d\u2060\ufeff]*[\u21b3\u2699\u25a0\u25b6\u23f9]/u;
const said = (l) => (MARKER.test(l) ? `(said) ${l}` : l);
// Split on every line break a log reader may honour, so a marker cannot hide behind \r or U+2028/9.
const pieces = (t) => t.split(/\r\n|[\r\n\u2028\u2029]/);

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Classifies a Bash command against the gates command: 'plain' (the command, optionally after
// `cd . &&` or `cd <session cwd> &&`, optionally with `2>&1`), 'piped' (same, plus one `| tail|head`
// count, so the call's exit status is the pipe's, not the gate's), or null (anything else).
export function gateCallKind(command, gates, cwd) {
  const g = gates ? squash(gates) : '';
  if (!g) return null;
  let c = squash(command ?? '');
  const cd = /^cd ([^\s;&|]+) && /.exec(c);
  if (cd) {
    const dir = cd[1];
    if (/[$`]/.test(dir)) return null;
    if (dir !== '.' && !(typeof cwd === 'string' && cwd !== '' && dir === cwd)) return null;
    c = c.slice(cd[0].length);
  }
  const m = new RegExp(`^${escRe(g)}(?: 2>&1)?( \\| (?:tail|head) (?:-\\d+|-n \\d+))?$`).exec(c);
  if (!m) return null;
  return m[1] ? 'piped' : 'plain';
}

// True for the gates command itself with no `cd` (or `cd .`), optionally `2>&1` and one `| tail|head`.
export function isGateCall(command, gates) {
  return gateCallKind(command, gates) !== null;
}

export function createFormatter({ onLine, onProgress, onMeta, gates = null } = {}) {
  let buf = '';
  // ids of Bash calls running the project's gates; their result tail is logged.
  const gateCalls = new Map(); // tool_use id -> 'plain' | 'piped'
  let sessionCwd = null;
  let gateResults = 0;
  let toolCalls = 0;
  // Set once the runner has asked this run to wind down. The CLI reports an
  // interrupted turn as `error_during_execution` with is_error: true — correct
  // from its side, misleading in a log the user is reading, because the stop was
  // requested. Verified against the real CLI in the M3 spike.
  let stopRequested = false;

  const line = (s) => onLine?.(s);
  const progress = (activity, extra = {}) =>
    onProgress?.({ text: `${short(activity, 80)} · ${toolCalls} tool calls`, activity: short(activity, 80), toolCalls, ...extra });

  function handle(ev) {
    if (ev.type === 'system' && ev.subtype === 'init') {
      if (typeof ev.cwd === 'string') sessionCwd = ev.cwd;
      if (ev.session_id) onMeta?.({ sessionId: ev.session_id });
      line(`▶ session ${ev.session_id ?? '?'} · model ${ev.model ?? '?'} · cwd ${ev.cwd ?? '?'}`);
      progress('starting');
    } else if (ev.type === 'assistant') {
      for (const c of ev.message?.content ?? []) {
        if (c.type === 'text' && c.text?.trim()) {
          for (const piece of pieces(c.text.trim())) line(said(piece));
          progress('writing');
        } else if (c.type === 'tool_use') {
          toolCalls++;
          const kind = gates && c.id && c.name === 'Bash' ? gateCallKind(c.input?.command, gates, sessionCwd) : null;
          if (kind) gateCalls.set(c.id, kind);
          line(`⚙ ${c.name} ${short(JSON.stringify(c.input ?? {}))}`);
          progress(c.name);
        }
      }
    } else if (ev.type === 'user' && gateCalls.size) {
      const blocks = Array.isArray(ev.message?.content) ? ev.message.content : [];
      for (const c of blocks) {
        if (c.type !== 'tool_result' || !gateCalls.has(c.tool_use_id)) continue;
        const kind = gateCalls.get(c.tool_use_id);
        gateCalls.delete(c.tool_use_id);
        gateResults++;
        // A piped call exits with the pipe's status, so the gate's own is not known.
        onMeta?.({ gates: { calls: gateResults, lastFailed: kind === 'piped' ? null : c.is_error === true } });
        const text = Array.isArray(c.content)
          ? c.content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n')
          : String(c.content ?? '');
        for (const l of text.split('\n').slice(-40)) line(`↳ ${l.length > 500 ? l.slice(0, 500) : l}`);
      }
    } else if (ev.type === 'result') {
      const cost = ev.total_cost_usd != null ? ` · $${ev.total_cost_usd.toFixed(4)}` : '';
      if (stopRequested) {
        line(`⏹ wound down after ${ev.num_turns ?? '?'} turns${cost} — no work was left half-done, and the session can be resumed`);
        progress('stopped', { turns: ev.num_turns ?? null });
        return;
      }
      line(`■ ${ev.subtype ?? 'result'} · ${ev.num_turns ?? '?'} turns${cost}`);
      if (ev.result) line(said(short(ev.result, 2000)));
      // Persisted because exit status alone does not say whether the *task* was
      // done: a run can finish `success` having explicitly reported that it could
      // not do the work. Callers that need the difference (the beads poller's
      // completion check) have to read what the agent actually concluded.
      //
      // The TAIL is kept rather than the head: a closing statement, and any
      // completion marker a caller asked for, live at the end.
      if (ev.result) onMeta?.({ resultText: tail(String(ev.result), 8000) });
      progress('done', { turns: ev.num_turns ?? null });
    }
    // other event types (user/tool_result etc.) are noise — skip
  }

  function dispatch(raw) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    try {
      handle(JSON.parse(trimmed));
    } catch {
      for (const piece of pieces(trimmed)) line(said(piece)); // stderr-ish / non-JSON output
    }
  }

  return {
    // Called by the runner when it starts the graceful-stop ladder.
    stopping() {
      stopRequested = true;
    },
    write(chunk) {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        dispatch(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    },
    flush() {
      dispatch(buf);
      buf = '';
    },
  };
}
