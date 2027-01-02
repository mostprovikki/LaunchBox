export const name = 'mac_note';
export const description = 'Leave a note before work that uses many cores of this Mac for more than a minute (a full test suite, a build, a video export): what it is, and about how many minutes it takes. The owner and other agents see it, so nobody has to guess why the Mac is slow. A new note replaces your last one. It goes away at its time, and when your session ends. Call mac_note_done if the work ends earlier.';
export const inputSchema = {
  type: 'object', required: ['what', 'minutes'],
  properties: {
    what: { type: 'string', description: 'What the work is, in a few words: "the full test suite". At most 120 characters.' },
    minutes: { type: 'integer', description: 'About how long it takes, from 1 to 240.' },
  },
};

export async function run({ what, minutes }, { call, caller }) {
  const { session, until, text } = await call('PUT', '/api/v2/mac/note', { pid: caller.pid, text: what, minutes });
  return `Noted for "${session}" until ${new Date(until).toTimeString().slice(0, 5)}: ${text}. Call mac_note_done when it ends.`;
}
