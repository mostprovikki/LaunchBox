// lib/agent-runs.js — read-only view of what runs now and how a bead's last run ended.
//
// Derives nothing a second time: reuses latestBeadRun (lib/inbox.js), findProject
// (lib/agent-beads.js) and branchFor (lib/worktree.js). Never reads run.logPath;
// only the closing message (`meta.resultText`, capped at SAID_CHARS) leaves here.
import { listRuns, getJob, getRun, listProjects } from './db.js';
import { latestBeadRun } from './inbox.js';
import { findProject } from './agent-beads.js';
import { branchFor } from './worktree.js';

export const SAID_CHARS = 1500;
const BEAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // no dash in front: matches agent-beads
const refuse = (status, message) => Object.assign(new Error(message), { status });

export function createAgentRuns({ db, branches = null }) {
  return {
    now() {
      const projectsById = new Map(listProjects(db).map((p) => [p.id, p.name]));
      const rows = [
        ...listRuns(db, { status: 'running', limit: 50 }),
        ...listRuns(db, { status: 'queued', limit: 50 }),
      ];
      const runs = rows.map((r) => {
        const job = getJob(db, r.jobId);
        const projectId = job?.params?._projectId ?? null;
        return {
          status: r.status,
          project: projectId ? (projectsById.get(projectId) ?? null) : null,
          bead: job?.params?._beadId ?? null,
          title: job?.params?._beadTitle ?? null,
          job: job?.name ?? '(deleted job)',
          since: r.status === 'running' ? (r.startedAt ?? r.createdAt) : r.createdAt,
        };
      });
      return { runs };
    },

    async result({ project: said, bead }) {
      const project = findProject(db, said);
      if (!BEAD_ID.test(bead ?? '')) throw refuse(400, `"${bead}" is not the id of a task`);
      const last = latestBeadRun(db, project.id, bead);
      if (!last) return { project: project.name, bead, ran: false };
      const run = getRun(db, last.runId);
      let outcome;
      if (run.status === 'running' || run.status === 'queued') outcome = 'running';
      else if (run.beadOutcome === 'closed') outcome = 'finished';
      else if (run.beadOutcome === 'handed-back') outcome = 'handed-back';
      else if (run.beadOutcome === 'stranded') outcome = 'stranded';
      else if (run.status === 'ok') outcome = 'ended-ok';
      else outcome = 'failed';

      let branch = null;
      if (branches?.tipOf) {
        const name = branchFor(project, bead);
        try {
          await branches.tipOf(project.path, name);
          branch = name;
        } catch {
          branch = null;
        }
      }

      let text = typeof run.meta?.resultText === 'string'
        ? run.meta.resultText.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[^\P{C}\n\t]/gu, ' ').trim()
        : '';
      if (!text) text = null;
      else if (text.length > SAID_CHARS) text = `…${text.slice(-(SAID_CHARS - 1))}`;

      return {
        project: project.name,
        bead,
        ran: true,
        outcome,
        status: run.status,
        since: run.startedAt ?? run.createdAt,
        at: run.finishedAt,
        branch,
        said: text,
      };
    },
  };
}
