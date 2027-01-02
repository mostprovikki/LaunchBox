// lib/agent-beads.js — an agent takes a bead, and hands it back, under a name of its own.
//
// bd refuses a second claim only when the two names differ, and every session the owner opens signs
// with the owner's git name. So LaunchBox makes the name, from the session it found by itself
// (lib/mac-load.js): claude:Editor@wG:p8 is agent, tab and pane. The pane is what makes it one of
// a kind, because two tabs can have one label; the label is for the owner to read.
//
// Nothing here adds a label: a project's autoLabel on a bead starts a run.
import { listProjects } from './db.js';
import { isSchedulerActor } from './beads.js';

/** The longest title, and the longest of each other text. */
export const FILE_MAX = Object.freeze({ title: 120, text: 2000 });
const FIELDS = [['why', 'Why'], ['done_when', 'Done when'], ['touches', 'Touches'], ['do_not_touch', 'Do not touch']];

const BEAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/; // no dash in front: bd would read a flag
const NONE = /no issues? found|not found/i;

const refuse = (status, message) => Object.assign(new Error(message), { status });
const plain = (s) => String(s ?? '').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40);

/** What was said, without hidden characters; a title is one line. */
function said(body, key) {
  const raw = typeof body[key] === 'string' ? body[key].replace(/\r\n?/g, '\n') : '';
  const text = (key === 'title' ? raw.replace(/[\p{C}\p{Z}]+/gu, ' ') : raw.replace(/[^\P{C}\n\t]+/gu, ' ')).trim();
  const max = FILE_MAX[key] ?? FILE_MAX.text;
  if (!text) throw refuse(400, `"${key}" must say something`);
  if (text.length > max) throw refuse(400, `"${key}" must be ${max} characters or less`);
  return text;
}

/** The name an agent signs with. `key` is that of lib/mac-load.js: pane:<id> or session:<id>. */
export function actorName({ agent, session, key }) {
  const at = key.indexOf(':');
  const id = key.slice(at + 1);
  return `${plain(agent)}:${plain(session)}@${key.startsWith('session:') ? id.slice(0, 8) : id}`;
}

// A tab can get a new label while its agent holds a bead, and a claim by hand has no label at all
// (claude@wG:p8, skills/registered-repo-session): agent and pane decide.
const who = (actor) => { const m = /^([^:@]+)(?::[^@]*)?@(\S+)$/.exec(actor ?? ''); return m && `${m[1]}@${m[2]}`; };
const sameHolder = (a, b) => who(a) !== null && who(a) === who(b);

/** The project an agent named, by name or path. Shared by every agent route. */
export function findProject(db, said) {
  const all = listProjects(db);
  const fits = all.filter((p) => p.path === said || p.name === said);
  if (fits.length === 1) return fits[0];
  if (fits.length) throw refuse(409, `two projects have the name "${said}". Give the full path of the folder.`);
  throw refuse(404, `LaunchBox does not know a project "${said}". It knows: ${all.map((p) => p.name).sort().join(', ')}`);
}

export function createAgentBeads({ db, beads, mac }) {
  function find(said) {
    return findProject(db, said);
  }
  const idOf = (bead) => { if (!BEAD_ID.test(bead ?? '')) throw refuse(400, `"${bead}" is not the id of a task`); return bead; };
  const startsItself = (project, bead) => project.state === 'active' && !!project.config?.autoLabel && bead.labels.includes(project.config.autoLabel);
  const noTask = (id, project) => refuse(404, `There is no task ${id} in ${project.name}.`);
  const busy = (project) => refuse(503, `The task list of ${project.name} is busy, so nothing changed. Try again in a minute.`);
  const taken = (id, holder) => refuse(409, isSchedulerActor(holder)
    ? `${id} is taken: LaunchBox runs it now. Take another one.`
    : `${id} is taken by ${holder}. Take another one, or ask the owner.`);

  async function read(project, id) {
    const bead = await beads.get(project, id);
    if (!bead) throw noTask(id, project);
    return bead;
  }

  const work = {
    async ready({ project: said }) {
      const project = find(said);
      const rows = await beads.readyAll(project);
      return { project: project.name, beads: rows.map((b) => ({ id: b.id, title: b.title, priority: b.priority, startsItself: startsItself(project, b) })) };
    },

    // Only these fields go in. Above all no label: the project's autoLabel would start a run.
    async file(body) {
      const project = find(body.project);
      const title = said(body, 'title');
      const description = FIELDS.map(([key, label]) => `**${label}** ${said(body, key)}`).join('\n\n');
      const actor = actorName(await mac.who({ pid: body.pid }));
      const res = await beads.create(project, { title, description, actor });
      if (res.busy) throw refuse(503, `The task list of ${project.name} did not answer in time, so it is not known if the task was filed. Look before you repeat it.`);
      if (!res.ok) throw refuse(502, res.reason);
      return { id: res.bead.id, title: res.bead.title };
    },

    async claim({ pid, project: said, bead }) {
      const project = find(said);
      const id = idOf(bead);
      const actor = actorName(await mac.who({ pid }));
      const res = await beads.claim(project, id, { actor });
      if (res.ok) return { id: res.bead?.id ?? id, title: res.bead?.title ?? '', actor };
      if (res.busy) throw busy(project);
      if (NONE.test(res.reason)) throw noTask(id, project);
      if (!res.claimedBy) throw refuse(409, res.reason);
      if (!sameHolder(res.claimedBy, actor)) throw taken(id, res.claimedBy);
      const mine = await read(project, id);
      return { id: mine.id, title: mine.title, actor: res.claimedBy };
    },

    async release({ pid, project: said, bead }) {
      const project = find(said);
      const id = idOf(bead);
      const actor = actorName(await mac.who({ pid }));
      const now = await read(project, id);
      if (now.status !== 'in_progress' || !now.assignee) throw refuse(409, `${now.id} is not taken, so there is nothing to release.`);
      if (!sameHolder(now.assignee, actor)) throw refuse(409, `${now.id} is held by ${now.assignee}, not by you. Only the holder can release it.`);
      const res = await beads.release(project, now.id, { actor });
      if (res.busy) throw busy(project);
      if (!res.ok) throw refuse(502, res.reason);
      return { id: now.id, startsItself: startsItself(project, now) };
    },
  };

  return Object.fromEntries(Object.entries(work).map(([name, fn]) => [name, async (body) => {
    try { return await fn(body); } catch (err) {
      if (err.busy) throw refuse(503, 'The task list is busy, so nothing changed. Try again in a minute.');
      throw err;
    }
  }]));
}
