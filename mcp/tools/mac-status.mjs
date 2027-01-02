export const name = 'mac_status';
export const description = 'Say whether this Mac is busy, which sessions use its CPU, and why, as far as they said. Look here before work that uses many cores for more than a minute (a full test suite, a build, a video export). If the Mac is busy and the work can wait, do something else first and look again in a few minutes.';
export const inputSchema = { type: 'object', properties: {} };

const clock = (iso) => new Date(iso).toTimeString().slice(0, 5);
const why = (s) => {
  if (s.note) return `: "${s.note.text}" until ${clock(s.note.until)}${s.note.over ? ', which has passed' : ''}`;
  return s.heavy ? ': heavy, and it left no note' : '';
};

export async function run(_, { call }) {
  const m = await call('GET', '/api/v2/mac');
  if (!m.ready) return 'LaunchBox has just started to measure. Look again in ten seconds.';
  const wait = m.load > m.cores * 2 ? ` ${Math.round(m.load)} programs wait for ${m.cores} cores.` : '';
  const who = m.sessions.filter((s) => s.pct >= 1 || s.note).map((s) => `${`${Math.round(s.pct)}%`.padStart(4)}  ${s.name}${s.main ? ` (mostly ${s.main})` : ''}${why(s)}`);
  return [`The Mac is ${m.busy ? 'BUSY' : 'calm'}: ${Math.round(m.total)}% of its CPU is in use.${wait}`, ...who].join('\n');
}
