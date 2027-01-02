// What the Mac page says (pages/mac.js). Pure: an answer of GET /api/v2/mac in, words out.
import { agentName, hm, mid, plural } from '../ui.js';

const QUIET_PCT = 1; // under this a session is only counted
export const pct = (n) => (n > 0 && n < 1 ? 'under 1%' : `${Math.round(n)}%`);
export const size = (bytes) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

export function span(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} min`;
  return min % 60 ? `${Math.floor(min / 60)} h ${min % 60} min` : `${min / 60} h`;
}

/** The headline names the one to look at, when there is one. */
export function headline(m) {
  if (!m.ready) return 'Measuring the Mac';
  const top = m.sessions.find((s) => s.heavy);
  if (top) return `${top.name} uses the most`;
  return m.busy ? 'The Mac is busy' : 'The Mac is calm';
}

export function summary(m) {
  if (!m.ready) return 'The first numbers take ten seconds.';
  const wait = m.load > m.cores * 2 ? ` Programs wait for their turn: ${Math.round(m.load)} at once, for ${m.cores} cores.` : '';
  return `${pct(m.total)} of its power is in use.${wait}`;
}

function noteLine(s, now) {
  if (s.note && !s.note.over) return { kind: 'note', text: `“${s.note.text}” until ${hm(s.note.until)}` };
  if (s.note) return { kind: 'warn', text: `“${s.note.text}” was to end at ${hm(s.note.until)}` };
  if (s.heavy) return { kind: 'warn', text: `Heavy for ${span(now - Date.parse(s.heavySince))}, and it left no note` };
  return null;
}

function askOf(s, now) {
  if (!s.heavy) return null;
  if (!s.canAsk) return { off: s.kind === 'run' ? 'A run without a window reads no messages. Stop it in Runs.' : 'It is not an agent in a herdr tab, so LaunchBox cannot write to it.' };
  const ago = s.askedAt ? now - Date.parse(s.askedAt) : Infinity;
  return ago < 5 * 60_000 ? { off: `Asked at ${hm(s.askedAt)}` } : { off: null };
}

export function rows(m, now) {
  const shown = m.sessions.filter((s) => s.pct >= QUIET_PCT || s.heavy || s.note);
  const quiet = m.sessions.length - shown.length;
  return {
    shown: shown.map((s) => ({
      key: s.key, name: s.name, title: s.title, share: pct(s.pct), width: Math.min(100, s.pct), heavy: s.heavy,
      facts: [s.main && `mostly ${s.main}`, size(s.rss)].filter(Boolean).join(', '),
      line: noteLine(s, now), ask: askOf(s, now),
    })),
    quiet: quiet ? `${plural(quiet, 'more session')} ${quiet === 1 ? 'uses' : 'use'} almost nothing.` : '',
  };
}

export function others(m) {
  const top = m.others.filter((o) => o.pct >= QUIET_PCT).slice(0, 5);
  return top.map((o) => ({ name: o.name, share: pct(o.pct), width: Math.min(100, o.pct), facts: o.rss ? size(o.rss) : 'Each too short to see whose it was' }));
}

const TALK_FIRST = 5;
/** What agents told each other, the newest first: an answer of GET /api/v2/agent-messages. */
export function talk(messages, now, all) {
  const shown = all ? messages : messages.slice(0, TALK_FIRST);
  return {
    shown: shown.map((m) => ({ from: agentName(m.from), to: agentName(m.to), text: m.text, when: `${mid(m.at, now)}${m.read ? '' : ', not read yet'}` })),
    more: messages.length - shown.length,
  };
}
