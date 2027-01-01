export const name = 'bead_ready';
export const description = 'List the tasks (beads) of a project that are ready to start and that nobody has taken. Use it before you pick a task. To take one, call bead_claim.';
export const inputSchema = {
  type: 'object', required: ['project'],
  properties: { project: { type: 'string', description: 'The name of the project in LaunchBox, usually that of its folder, or the full path of the folder.' } },
};
const SHOWN = 40;

export async function run({ project }, { call }) {
  const { project: name, beads } = await call('POST', '/api/v2/agent-beads/ready', { project });
  if (!beads.length) return `No task of ${name} is ready.`;
  const lines = beads.slice(0, SHOWN).map((b) => `${b.id}  P${b.priority ?? '?'}  ${b.title}${b.startsItself ? '  (LaunchBox starts this one by itself)' : ''}`);
  return [`Ready in ${name}:`, ...lines, ...(beads.length > SHOWN ? [`and ${beads.length - SHOWN} more`] : [])].join('\n');
}
