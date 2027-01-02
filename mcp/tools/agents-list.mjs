export const name = 'agents_list';
export const description = 'List the other agents that are open in tabs on this Mac, with the names that message_send needs and what each works on.';
export const inputSchema = { type: 'object', properties: {} };
const STATUS = { working: 'works now', blocked: 'waits for the owner' };

export async function run(_, { call, caller }) {
  const { agents } = await call('POST', '/api/v2/agent-messages/agents', { pid: caller.pid });
  return agents.map((a) => (a.you ? `${a.name}  (you)` : [a.name, STATUS[a.status] ?? 'is idle', a.title].filter(Boolean).join('  '))).join('\n');
}
