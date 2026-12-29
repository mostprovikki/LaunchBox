// lib/agents.js — which programs may work on a bead, and how the core talks to one.
//
// An agent is an extension (lib/extensions.js) that also declares `agent`:
//
//   label                       its name in a sentence ("Claude")
//   program: {key, fallback}    the setting that names its program, and the value when it is blank
//   runs: ['bead','review']     the unattended work it takes. A kind that is not named is never given to it.
//   lock                        what holds such a run: 'own' (the program's own sandbox, set up by its
//                               command()) or {hosts, write, read, mach} (lib/run-lock.js holds it).
//                               Without one it gets no unattended work.
//   env                         prefixes of its own variables; a run gets no other agent's (its key)
//   readUsage(ctx)              optional: how much of the account's limits is used (lib/usage.js)
//   sessions                    optional: { createIndex, readImage, ROW_UUID_RE }, its session files
//   liveSubagents(sessionId)    optional: helpers a run still has at work (lib/runner.js)
//
// A project names its agent in `.scheduler.json` ("agent"); without one it is DEFAULT_AGENT. This
// file is locked and sealed (lib/guard-files.js): it is what stops a repo from handing its beads to
// a job type that sets no limits, such as `command`.
export const DEFAULT_AGENT = 'claude';
export const AGENT_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;

const WORK = { bead: 'beads', review: 'reviews' };

export function createAgents(extensions) {
  const map = new Map([...(extensions?.values() ?? [])].filter((e) => e.agent).map((e) => [e.id, { id: e.id, ...e.agent }]));
  const idOf = (config) => config?.agent ?? DEFAULT_AGENT;

  // The agent for this kind of run of a project: { agent } or { problem }, in words.
  function forRun(config, kind) {
    const id = idOf(config);
    const agent = map.get(id);
    if (!agent) return { agent: null, problem: `this project's agent is "${id}", which LaunchBox does not have` };
    if (!agent.runs?.includes(kind)) return { agent: null, problem: `"${id}" does not take ${WORK[kind] ?? kind}` };
    if (!agent.lock) return { agent: null, problem: `nothing would hold "${id}" on unattended ${WORK[kind] ?? kind}, so it gets none` };
    return { agent, problem: null };
  }

  return { list: () => [...map.values()], get: (id) => map.get(id) ?? null, main: () => map.get(DEFAULT_AGENT) ?? null, idOf, forRun };
}
