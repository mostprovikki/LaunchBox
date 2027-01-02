export const name = 'mac_note_done';
export const description = 'Take away the note that you left with mac_note, because the heavy work has ended.';
export const inputSchema = { type: 'object', properties: {} };

export async function run(_, { call, caller }) {
  const { session, had } = await call('DELETE', '/api/v2/mac/note', { pid: caller.pid });
  return had ? `The note of "${session}" is gone.` : `"${session}" had no note.`;
}
