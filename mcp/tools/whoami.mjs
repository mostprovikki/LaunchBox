export const name = 'whoami';
export const description = 'Say which session you are for LaunchBox, the scheduler on this Mac: the name of your tab, as the owner sees it on the Mac page. Use it when you have to name yourself, or to see whether LaunchBox can place you.';
export const inputSchema = { type: 'object', properties: {} };

export async function run(_, { call, caller }) {
  const { session, title } = await call('POST', '/api/v2/mac/who', { pid: caller.pid });
  return `You are the session "${session}"${title ? ` (${title})` : ''} for LaunchBox.`;
}
