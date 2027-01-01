export const name = 'bead_release';
export const description = 'Hand back a task (bead) that you took with bead_claim and will not finish, so that others can take it. Write on the task where you stopped first. Only the session that holds it can do this. It does not close the task.';
export const inputSchema = {
  type: 'object', required: ['project', 'bead'],
  properties: {
    project: { type: 'string', description: 'The name of the project in LaunchBox, or the full path of its folder.' },
    bead: { type: 'string', description: 'The id of the task.' },
  },
};

export async function run({ project, bead }, { call, caller }) {
  const { id, startsItself } = await call('POST', '/api/v2/agent-beads/release', { pid: caller.pid, project, bead });
  return `${id} is free again.${startsItself ? ' It is marked for unattended work, so LaunchBox may start it by itself now.' : ''}`;
}
