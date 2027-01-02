// lib/agent-messages.js — agents in herdr tabs leave each other messages through LaunchBox.
//
// Two rules keep this from becoming a way around the owner:
//   * What one agent wrote is never typed into another agent's tab: there it would read like the
//     owner. The tab gets one fixed line (NUDGE), and the agent fetches the message with a tool.
//   * LaunchBox says who sent it, from the caller's process (lib/mac-load.js), and each message is
//     handed over marked as another agent's words.
import { actorName } from './agent-beads.js';

export const NUDGE = 'There is a message for you in LaunchBox: call messages_read.';
export const MAX_CHARS = 1000;
export const PER_HOUR = 20; // for one sender, so two agents cannot talk in circles
export const NUDGE_AGAIN_MS = 5 * 60_000;
export const KEEP_MS = 7 * 86_400_000;
const AT_ONCE = 20; // messages in one answer
const TICK_MS = 30_000;

const refuse = (status, message) => Object.assign(new Error(message), { status });
const iso = (ms) => new Date(ms).toISOString();

export function createAgentMessages({ db, mac, now = () => Date.now() }) {
  let timer = null;
  const sql = {
    add: db.prepare('INSERT INTO agent_messages (fromId, fromName, toId, toName, text, at) VALUES (?, ?, ?, ?, ?, ?)'),
    sent: db.prepare('SELECT COUNT(*) AS n FROM agent_messages WHERE fromId = ? AND at > ?'),
    unread: db.prepare('SELECT * FROM agent_messages WHERE toId = ? AND readAt IS NULL ORDER BY id LIMIT ?'),
    left: db.prepare('SELECT COUNT(*) AS n FROM agent_messages WHERE toId = ? AND readAt IS NULL'),
    read: db.prepare('UPDATE agent_messages SET readAt = ? WHERE id = ?'),
    untold: db.prepare('SELECT DISTINCT toId FROM agent_messages WHERE readAt IS NULL AND toldAt IS NULL'),
    told: db.prepare('UPDATE agent_messages SET toldAt = ? WHERE toId = ? AND readAt IS NULL AND toldAt IS NULL'),
    untell: db.prepare('UPDATE agent_messages SET toldAt = NULL WHERE toId = ? AND toldAt = ?'),
    lastTold: db.prepare('SELECT MAX(toldAt) AS at FROM agent_messages WHERE toId = ?'),
    tidy: db.prepare('DELETE FROM agent_messages WHERE at < ?'),
    all: db.prepare('SELECT * FROM agent_messages ORDER BY id DESC LIMIT ?'),
  };

  // The id is agent and pane: a renamed tab is the same one, another kind of agent in it is not.
  const withName = (a) => ({ ...a, id: `${a.agent}@${a.key}`, name: actorName(a) });
  const inTabs = async () => (await mac.agents()).map(withName);

  async function caller(pid) {
    const { id } = withName(await mac.who({ pid }));
    const all = await inTabs();
    const me = all.find((a) => a.id === id);
    if (!me) throw refuse(409, 'the caller is not an agent in a herdr tab, so it cannot send or get messages');
    return { me, all };
  }

  /** Tell a tab, if this is a good moment. -> was it told */
  async function nudge(a) {
    // In the tab the owner looks at, a half-written line would be sent together with ours.
    if (a.focused || a.status === 'blocked') return false;
    const at = now();
    if (at - (sql.lastTold.get(a.id).at ?? -Infinity) < NUDGE_AGAIN_MS) return false;
    if (!sql.told.run(at, a.id).changes) return false; // before the wait, so two senders type one line
    try {
      await mac.type(a.pane, NUDGE);
      return true;
    } catch {
      sql.untell.run(a.id, at);
      return false;
    }
  }

  async function nudgeAll() {
    sql.tidy.run(now() - KEEP_MS);
    const waiting = new Set(sql.untold.all().map((r) => r.toId));
    if (!waiting.size) return;
    for (const a of await inTabs()) if (waiting.has(a.id)) await nudge(a);
  }

  return {
    nudgeAll,
    start() {
      if (timer) return;
      timer = setInterval(() => nudgeAll().catch((err) => console.warn(`messages: no tab was told — ${err?.message ?? err}`)), TICK_MS);
      timer.unref?.();
    },
    stop() { clearInterval(timer); timer = null; },

    async agents({ pid }) {
      const { me, all } = await caller(pid);
      return { agents: all.map((a) => ({ name: a.name, title: a.title, status: a.status, you: a.id === me.id })) };
    },

    async send({ pid, to, text }) {
      const said = typeof text === 'string' ? text.replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim() : '';
      if (!said) throw refuse(400, 'the message must say something');
      if (said.length > MAX_CHARS) throw refuse(400, `a message must be ${MAX_CHARS} characters or less. Say where to read the rest.`);
      const { me, all } = await caller(pid);
      const other = all.find((a) => a.name === to);
      if (!other) throw refuse(404, `there is no agent with the name "${to}". Call agents_list for the names.`);
      if (other.id === me.id) throw refuse(400, 'that is you');
      const at = now();
      if (sql.sent.get(me.id, at - 3_600_000).n >= PER_HOUR) throw refuse(429, `you sent ${PER_HOUR} messages in an hour, and that is the limit. Go on with your work, or ask the owner.`);
      sql.add.run(me.id, me.name, other.id, other.name, said, at);
      return { to: other.name, told: await nudge(other) };
    },

    async read({ pid }) {
      const { me } = await caller(pid);
      const rows = sql.unread.all(me.id, AT_ONCE);
      const at = now();
      for (const r of rows) sql.read.run(at, r.id);
      return { messages: rows.map((r) => ({ from: r.fromName, text: r.text, at: iso(r.at) })), left: sql.left.get(me.id).n };
    },

    /** For the owner's page: the newest first. */
    all(limit = 50) {
      return { messages: sql.all.all(limit).map((r) => ({ id: r.id, from: r.fromName, to: r.toName, text: r.text, at: iso(r.at), read: r.readAt !== null })) };
    },
  };
}
