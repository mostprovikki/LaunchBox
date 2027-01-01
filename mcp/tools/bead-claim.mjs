export const name = 'bead_claim';
export const description = 'Take a task (bead) under a name of your own, before you change anything for it. If another session has it, you are told who, and you must not work on it. You may claim again what you already have. Use this and not `bd update --claim`: that signs with the name of the owner, and then a second agent can take the same task.';
export const inputSchema = {
  type: 'object', required: ['project', 'bead'],
  properties: {
    project: { type: 'string', description: 'The name of the project in LaunchBox, or the full path of its folder.' },
    bead: { type: 'string', description: 'The id of the task, for example tidepool-4k2.' },
  },
};

export async function run({ project, bead }, { call, caller }) {
  const { id, title, actor } = await call('POST', '/api/v2/agent-beads/claim', { pid: caller.pid, project, bead });
  return `You have ${id} now: ${title}\nYou are ${actor}. If you stop before it is done, call bead_release.`;
}
