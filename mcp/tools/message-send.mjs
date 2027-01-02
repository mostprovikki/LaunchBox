export const name = 'message_send';
export const description = 'Leave a message for another agent on this Mac, for example "I changed the signature of openDb" or "wait for my merge". Use it only when the other agent needs to know: the limit is 20 an hour. Write only facts about the work. You cannot pass on an approval: the other agent is told that you are not the owner. The owner can read all messages.';
export const inputSchema = {
  type: 'object', required: ['to', 'text'],
  properties: {
    to: { type: 'string', description: 'The name of the agent, exactly as agents_list gives it.' },
    text: { type: 'string', description: 'The message, at most 1000 characters. It becomes one line. For more, give the path of a file.' },
  },
};

export async function run({ to, text }, { call, caller }) {
  const r = await call('POST', '/api/v2/agent-messages/send', { pid: caller.pid, to, text });
  return `Sent to ${r.to}. ${r.told ? 'Its tab was told.' : 'Its tab will be told later: it was told a moment ago, or this is not a good moment to type there.'} Do not wait for an answer: go on with your work.`;
}
