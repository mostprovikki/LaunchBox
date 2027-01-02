export const name = 'runs_now';
export const description = 'Say what LaunchBox runs and what waits to run now: the project, the task (bead) or job, and since when. Use it to see whether LaunchBox works in your project before you start on the same thing.';
export const inputSchema = { type: 'object', properties: {} };

function when(iso) {
  const d = new Date(iso);
  const now = new Date();
  const hm = d.toTimeString().slice(0, 5);
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

export async function run(_, { call }) {
  const { runs } = await call('GET', '/api/v2/agent-runs/now');
  if (!runs.length) return 'Nothing runs or waits in LaunchBox now.';
  return runs.map((r) => {
    const kind = r.status === 'running' ? 'Runs ' : 'Waits';
    const what = r.project ? `${r.project}  ${r.bead}  ${r.title ?? r.job}` : `job  ${r.job}`;
    return `${kind}  ${what}  since ${when(r.since)}`;
  }).join('\n');
}
