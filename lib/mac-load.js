// lib/mac-load.js — who uses the Mac now, and why.
//
// The numbers are measured: `ps` every few seconds, and each process counted for the session it
// was started from. The reason comes from the agents: a note says what the heavy work is and how
// long it takes. A note is never needed for the numbers, so a forgotten one hides nothing.
//
// A session is a herdr pane (its shell and everything below it), or a Claude session outside
// herdr. A `claude -p` run is a session of its own, also when it runs inside a pane.
//
// Not known: whose a program was that started and ended between two looks (its work is in the total
// and has a row of its own), and one that has left its session (listed under its own name).
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { cpus, homedir, loadavg } from 'node:os';
import { join } from 'node:path';
import { getSetting, setSetting } from './db.js';

export const SAMPLE_MS = 10_000;
export const HEAVY_PCT = 15; // of the whole Mac; a session is heavy from here...
const CALM_PCT = 8; // ...until it falls under this, so a short dip does not start the clock again
export const HEAVY_AFTER_MS = 60_000;
export const BUSY_PCT = 75;
const BUSY_LOAD = 4; // waiting programs for each core
export const NOTE_MAX_CHARS = 120;
export const NOTE_MAX_MIN = 240;
export const ASK_AGAIN_MS = 5 * 60_000;
const NOTES_KEY = 'macNotes';
const CLAUDE_SESSIONS = join(homedir(), '.claude', 'sessions');

const refuse = (status, message) => Object.assign(new Error(message), { status });

// ---------------------------------------------------------------- reading `ps`

/** `pid ppid cputime rss command` lines -> Map of pid to { ppid, cpu (seconds), rss (bytes), cmd }. */
export function parsePs(text) {
  const out = new Map();
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const [days, clock] = m[3].includes('-') ? m[3].split('-') : [0, m[3]];
    const cpu = Number(days) * 86_400 + clock.split(':').reduce((s, part) => s * 60 + Number(part), 0);
    out.set(Number(m[1]), { ppid: Number(m[2]), cpu, rss: Number(m[4]) * 1024, cmd: m[5] });
  }
  return out;
}

/** What a person calls this program: the app it belongs to, or its file name. */
export function programName(cmd) {
  const app = /\/([^/]+)\.app\//.exec(cmd);
  if (app) return app[1];
  if (/(^|\/)\d+\.\d+\.\d+$/.test(cmd)) return 'claude'; // its file is named after its version
  if (/^\/(System|usr\/libexec|usr\/sbin|sbin|Library)\//.test(cmd)) return 'macOS';
  // `ps` cuts a long name: "Google Chrome He" is a helper of Google Chrome.
  return cmd.replace(/^\(|\)$/g, '').split('/').at(-1).replace(/^-/, '').replace(/ He(lper.*)?$/, '');
}

/** The way up from a process: [pid, its parent, ...]. */
function lineage(procs, pid) {
  const line = [];
  for (let at = pid; at > 1 && procs.has(at) && line.length < 64; at = procs.get(at).ppid) line.push(at);
  return line;
}

/**
 * The sessions that can own a process: Map of root pid to { key, name, title, kind, pane }.
 * `panes`: { pane, shellPid, tab, title, agent }. `claude`: { pid, sessionId, name, entrypoint }.
 */
export function sessionRoots(procs, panes, claude) {
  const roots = new Map();
  for (const p of panes) {
    if (procs.has(p.shellPid)) roots.set(p.shellPid, { key: `pane:${p.pane}`, name: p.tab, title: p.title, kind: 'pane', pane: p.agent ? p.pane : null });
  }
  for (const s of claude) {
    if (!procs.has(s.pid) || !/claude|\d+\.\d+\.\d+/.test(procs.get(s.pid).cmd)) continue; // an old file, and the pid is someone else's
    const run = String(s.entrypoint).startsWith('sdk');
    const home = lineage(procs, s.pid).map((pid) => roots.get(pid)).find(Boolean);
    if (home && !run) home.title = s.name || home.title;
    else roots.set(s.pid, { key: `session:${s.sessionId}`, name: s.name || s.sessionId.slice(0, 8), title: run ? 'A run without a window' : 'Outside herdr', kind: run ? 'run' : 'session', pane: null });
  }
  return roots;
}

/** CPU and memory of each session and of each other program, between two looks. Shares are of the whole Mac. */
export function shareOut({ before, now, seconds, roots, cores }) {
  const sessions = new Map([...roots].map(([pid, r]) => [r.key, { ...r, rootPid: pid, pct: 0, rss: 0, programs: new Map() }]));
  const others = new Map();
  for (const [pid, p] of now) {
    const old = before.get(pid);
    // A pid that is new, or used again, has done all of its work since the last look.
    const used = old && old.cmd === p.cmd && old.cpu <= p.cpu ? p.cpu - old.cpu : p.cpu;
    const pct = Math.min(100, (used / seconds / cores) * 100);
    const rootPid = lineage(now, pid).find((x) => roots.has(x));
    const name = programName(p.cmd);
    let row = rootPid ? sessions.get(roots.get(rootPid).key) : others.get(name);
    if (!row) others.set(name, row = { name, pct: 0, rss: 0 });
    row.pct += pct;
    row.rss += p.rss;
    row.programs?.set(name, (row.programs.get(name) ?? 0) + pct);
  }
  const heaviest = (a, b) => b.pct - a.pct || b.rss - a.rss;
  return {
    sessions: [...sessions.values()].map(({ programs, ...s }) => ({
      ...s, main: [...programs].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    })).sort(heaviest),
    others: [...others.values()].sort(heaviest),
  };
}

// ---------------------------------------------------------------- the live part

/** What the agent reads. Only numbers of our own go in: nothing a request or a page can word. */
export const askText = (pct) => `Sent with the "Ask to slow down" button in LaunchBox: the Mac is slow, and this session uses about ${Math.round(pct)}% of its CPU. `
  + 'Please lower the load if you can: fewer parallel jobs, or wait and go on later. '
  + 'If the work has to go on now, leave a note with the LaunchBox tool mac_note: what it is, and about how many minutes it takes. Without that tool, say it here.';

/** The time all cores have worked, and all the time there was. */
const cpuClock = () => cpus().reduce((sum, { times: t }) => {
  const all = t.user + t.nice + t.sys + t.irq + t.idle;
  return { busy: sum.busy + all - t.idle, all: sum.all + all };
}, { busy: 0, all: 0 });

const run = (file, args) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 8000, maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
    if (err) reject(Object.assign(err, { stdout, stderr })); else resolve(stdout);
  });
});

export function readClaudeSessions(dir = CLAUDE_SESSIONS) {
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  return names.filter((n) => n.endsWith('.json')).flatMap((n) => {
    try {
      const d = JSON.parse(readFileSync(join(dir, n), 'utf8'));
      return Number.isInteger(d.pid) && typeof d.sessionId === 'string' ? [d] : [];
    } catch { return []; }
  });
}

export function createMacLoad({
  db, exec = run, herdr = 'herdr', claudeSessions = readClaudeSessions,
  now = () => Date.now(), cores = cpus().length, load = () => loadavg()[0], clock = cpuClock,
}) {
  let last = null; // the last look: { at, procs, roots, clock }
  let shares = null;
  let timer = null;
  let looking = null;
  const shells = new Map(); // herdr terminal -> pid of its shell, which never changes
  let panes = [];
  const heavySince = new Map();
  const askedAt = new Map();

  let notes = [];
  try { notes = JSON.parse(getSetting(db, NOTES_KEY, '[]')); } catch { /* a broken value is no notes */ }
  if (!Array.isArray(notes)) notes = [];
  const keep = (next) => {
    if (JSON.stringify(next) !== JSON.stringify(notes)) setSetting(db, NOTES_KEY, JSON.stringify(next));
    notes = next;
  };

  async function readPanes() {
    try {
      const ask = async (...args) => JSON.parse(await exec(herdr, args)).result;
      const [p, t] = [await ask('pane', 'list'), await ask('tab', 'list')];
      const tabs = new Map(t.tabs.map((x) => [x.tab_id, x.label]));
      const next = [];
      for (const x of p.panes) {
        if (!shells.has(x.terminal_id)) {
          const info = await ask('pane', 'process-info', '--pane', x.pane_id);
          shells.set(x.terminal_id, info.process_info.shell_pid);
        }
        next.push({ pane: x.pane_id, shellPid: shells.get(x.terminal_id), tab: tabs.get(x.tab_id) ?? x.pane_id, title: x.terminal_title_stripped ?? '', agent: x.agent ?? null, status: x.agent_status ?? null, focused: x.focused === true });
      }
      panes = next;
    } catch { /* no herdr, or it does not answer: the last list stays, and dead shells drop out */ }
  }

  async function look() {
    await readPanes();
    const procs = parsePs(await exec('/bin/ps', ['-Ao', 'pid=,ppid=,cputime=,rss=,comm=']));
    const at = now();
    const time = clock();
    const roots = sessionRoots(procs, panes, claudeSessions());
    const seconds = last ? (at - last.at) / 1000 : 0;
    if (seconds > 0) {
      shares = shareOut({ before: last.procs, now: procs, seconds, roots, cores });
      const spent = time.all - last.clock.all;
      shares.total = spent > 0 ? ((time.busy - last.clock.busy) / spent) * 100 : 0;
      const gap = shares.total - [...shares.sessions, ...shares.others].reduce((sum, x) => sum + x.pct, 0);
      if (gap >= 1) shares.others.push({ name: 'Programs that came and went', pct: gap, rss: 0 });
      shares.others.sort((a, b) => b.pct - a.pct);
      const keys = new Set();
      for (const s of shares.sessions) {
        keys.add(s.key);
        if (s.pct >= HEAVY_PCT) { if (!heavySince.has(s.key)) heavySince.set(s.key, last.at); } else if (s.pct < CALM_PCT) heavySince.delete(s.key);
      }
      for (const map of [heavySince, askedAt]) for (const k of map.keys()) if (!keys.has(k)) map.delete(k);
    }
    last = { at, procs, roots, clock: time };
    tidyNotes();
  }

  /** One look at a time; a second caller gets the one that is under way. */
  const sample = () => (looking ??= look().finally(() => { looking = null; }));

  const isHeavy = (key) => heavySince.has(key) && now() - heavySince.get(key) >= HEAVY_AFTER_MS;

  // A note goes when its session is gone. Past its time it stays only while the work goes on.
  function tidyNotes() {
    keep(notes.filter((n) => last.procs.has(n.ownerPid) && last.roots.get(n.rootPid)?.key === n.key
      && (n.until > now() || isHeavy(n.key))));
  }

  // herdr types a line and Enter. On a question, or on a screen herdr has no rule for (it calls that
  // idle too), the Enter would answer for the owner. So a tab must be known to be at its prompt: by a
  // rule of herdr, or by the last lines of Antigravity, for whose prompt herdr has none.
  async function atPrompt(pane) {
    const seen = JSON.parse(await exec(herdr, ['agent', 'explain', '--json', pane]));
    if (seen.visible_blocker || seen.state === 'blocked') return false;
    if (seen.matched_rule) return true;
    const screen = await exec(herdr, ['agent', 'read', pane, '--source', 'visible']);
    return /\? for shortcuts/.test(screen.split('\n').filter((l) => l.trim()).slice(-2).join('\n'));
  }

  /** Only for words of our own: what is typed into a tab reads like the owner. */
  async function type(pane, text) {
    if (!await atPrompt(pane)) throw refuse(409, 'it shows a question or a screen that LaunchBox does not know: open its tab');
    await exec(herdr, ['agent', 'prompt', pane, text]);
  }

  /** The session a process belongs to, and the process in it that must live for a note to stay. */
  async function ownerOf(pid) {
    if (!Number.isInteger(pid) || pid < 2) throw refuse(400, 'pid must be the number of a running process');
    await sample();
    const line = lineage(last.procs, pid);
    const i = line.findIndex((x) => last.roots.has(x));
    if (i === -1) throw refuse(409, 'this command does not run inside a session that LaunchBox can see');
    const rootPid = line[i];
    const root = last.roots.get(rootPid);
    return { key: root.key, name: root.name, title: root.title, agent: programName(last.procs.get(pid).cmd), rootPid, ownerPid: root.kind === 'pane' && i > 0 ? line[i - 1] : rootPid };
  }

  return {
    sample,

    start() {
      if (timer) return;
      const tick = () => sample().catch((err) => console.warn(`mac: could not look — ${err?.message ?? err}`));
      tick();
      timer = setInterval(tick, SAMPLE_MS);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },

    /** What the page shows. `ready` is false until there have been two looks. */
    snapshot() {
      const waiting = load();
      const total = shares?.total ?? null;
      return {
        ready: !!shares, asOf: last ? new Date(last.at).toISOString() : null, cores, load: waiting, total,
        busy: !!shares && (total >= BUSY_PCT || waiting >= BUSY_LOAD * cores),
        sessions: (shares?.sessions ?? []).map(({ rootPid, pane, ...s }) => {
          const note = notes.find((n) => n.key === s.key);
          const heavy = isHeavy(s.key);
          return {
            ...s, heavy, heavySince: heavy ? new Date(heavySince.get(s.key)).toISOString() : null,
            note: note ? { text: note.text, since: new Date(note.at).toISOString(), until: new Date(note.until).toISOString(), over: note.until <= now() } : null,
            canAsk: !!pane, askedAt: askedAt.has(s.key) ? new Date(askedAt.get(s.key)).toISOString() : null,
          };
        }),
        others: shares?.others ?? [],
      };
    },

    async addNote({ pid, text, minutes }) {
      const said = typeof text === 'string' ? text.replace(/[\p{C}\s]+/gu, ' ').trim() : '';
      if (!said) throw refuse(400, 'text must say what the work is');
      if (said.length > NOTE_MAX_CHARS) throw refuse(400, `text must be ${NOTE_MAX_CHARS} characters or less`);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > NOTE_MAX_MIN) throw refuse(400, `minutes must be a whole number from 1 to ${NOTE_MAX_MIN}`);
      const { name, title, agent, ...owner } = await ownerOf(pid);
      const at = now();
      keep([...notes.filter((n) => n.key !== owner.key), { ...owner, text: said, at, until: at + minutes * 60_000 }]);
      return { session: name, text: said, until: new Date(at + minutes * 60_000).toISOString() };
    },

    /** The session a process belongs to. The caller says a pid, never a name. */
    async who({ pid }) {
      const { key, name, title, agent } = await ownerOf(pid);
      return { session: name, title, agent, key };
    },

    /** The agents in herdr tabs now. */
    async agents() {
      await sample();
      return panes.filter((p) => p.agent && last.roots.has(p.shellPid)).map((p) => {
        const { key, name, title } = last.roots.get(p.shellPid);
        return { key, pane: p.pane, agent: p.agent, session: name, title, status: p.status, focused: p.focused };
      });
    },

    type,

    async endNote({ pid }) {
      const { key, name } = await ownerOf(pid);
      const had = notes.some((n) => n.key === key);
      keep(notes.filter((n) => n.key !== key));
      return { session: name, had };
    },

    /** Send the fixed message to the agent of a session. The pane is ours, never the caller's. */
    async ask({ key }) {
      const s = shares?.sessions.find((x) => x.key === key);
      if (!s) throw refuse(404, 'that session is not there any more');
      if (!s.pane) throw refuse(409, 'LaunchBox cannot write to this session: it is not an agent in a herdr tab');
      if (now() - (askedAt.get(key) ?? -Infinity) < ASK_AGAIN_MS) throw refuse(429, 'it was asked less than five minutes ago');
      askedAt.set(key, now()); // before the wait, so two clicks send one message
      try {
        await type(s.pane, askText(s.pct));
      } catch (err) {
        askedAt.delete(key);
        if (err.status) throw err;
        if (/agent_blocked/.test(`${err.stdout}${err.stderr}`)) throw refuse(409, 'it waits for an answer from you: open its tab');
        throw refuse(502, 'herdr did not take the message');
      }
      return { asked: s.name };
    },
  };
}
