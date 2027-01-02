export const name = 'bead_file';
export const description = 'File a new task (bead) for something you found that is not part of your own task, so that it is not lost. Look with bead_ready first if it is there already. Nothing starts: the owner decides who works on it. Write it so that someone who was not here can finish it.';
const text = (description) => ({ type: 'string', description });
export const inputSchema = {
  type: 'object', required: ['project', 'title', 'why', 'done_when', 'touches', 'do_not_touch'],
  properties: {
    project: text('The name of the project in LaunchBox, or the full path of its folder.'),
    title: text('What is wrong or missing, in one line of at most 120 characters.'),
    why: text('One paragraph: what is wrong or missing, and what it costs.'),
    done_when: text('How a stranger can check that it is done: the name of a test, or a command and what it prints.'),
    touches: text('The files or pages it changes.'),
    do_not_touch: text('What has to stay as it is.'),
  },
};

export async function run(args, { call, caller }) {
  const { id, title } = await call('POST', '/api/v2/agent-beads/file', { ...args, pid: caller.pid });
  return `Filed as ${id}: ${title}. Nobody has it, and it does not start by itself. To work on it yourself, call bead_claim.`;
}
