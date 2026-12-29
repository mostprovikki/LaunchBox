// What Today says, as plain values: no page, no markup (today.js draws and escapes).
// `today` is GET /api/v2/today, `overview` is GET /api/v2/overview. The words are the
// mock's (docs/design/v3/mock.js: cards, dial, spend). What is not known is said to be
// not known, never 0.
import { daemonFault, fmtPct } from '../../v2/pages/overview-logic.js';
import { hm, mid, plural } from '../ui.js';

const HOUR = 3_600_000;
const NEXT_MS = 10 * HOUR; // "The next 10 hours", the reach of the sky stripe
const ROWS = 3;

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);
const clamp = (n) => Math.max(0, Math.min(100, n));

/** 21 min, 1 h 5 min */
export function took(ms) {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : m < 1 ? 'under a minute' : `${m} min`;
}

const ahead = (ms) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? 'now' : m < 60 ? `in ${m} min` : `in ${Math.round(m / 60)} h`;
};

// ---- the headline -----------------------------------------------------------
const WORD = ['No', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine'];

/** Stands in for the headline until the first answer. */
export function greeting(at) {
  const h = new Date(at).getHours();
  return h < 5 || h >= 18 ? 'Good evening' : h < 12 ? 'Good morning' : 'Good afternoon';
}

/** `unread`: how many projects could not be read, so the count may be short. */
export function headline(count, unread = 0) {
  if (!count) return unread ? 'Nothing else needs you' : 'Nothing needs you';
  return `${WORD[count] ?? count} ${count === 1 ? 'thing needs' : 'things need'} you`;
}

// ---- first use --------------------------------------------------------------
/** No project, no job, and nothing ever happened. An engine that is off is not "no project". */
export function isFirstUse(today, overview) {
  const n = overview?.next24h;
  return overview?.automation?.projects?.length === 0
    && n?.fires?.length === 0 && n.beyond?.length === 0 && n.disabledNeverFireCount === 0
    && !overview.running?.runs?.length && !today?.since?.groups?.length && !today?.needs?.count;
}

// ---- since the last visit ---------------------------------------------------
// [count, words, the filter of Runs that shows them]
const OUTCOMES = [
  ['finished', 'finished', 'ok'], ['failed', 'failed', 'bad'],
  ['handedBack', 'handed back', 'bad'], ['notRun', 'did not run', 'none'],
];

export function sinceCard(since, now) {
  const top = (since.groups ?? []).reduce((a, b) => (b.tries > (a?.tries ?? 0) ? b : a), null);
  return {
    title: since.from ? `Since you last looked, ${mid(since.from, now)}` : 'The last 10 hours',
    nums: OUTCOMES.filter(([key]) => since.counts[key] > 0)
      .map(([key, text, filter]) => ({ key, n: since.counts[key], text, filter })),
    more: top?.tries > 2 ? `${top.title} was tried ${top.tries} times` : null,
  };
}

// ---- what starts next -------------------------------------------------------
const windowOf = (h, key) => h?.windows?.find((w) => w.key === key);
const time = (iso) => (iso ? Date.parse(iso) : 0);

// Of the limits over their line, the one that resets last. The server's reason names
// only the first, but work goes on when the last one resets.
function lastLimit(h) {
  const over = (h?.windows ?? []).filter((w) => !w.unknown && w.percent >= w.reservePct);
  const hot = h?.guard?.pauseOnWarning === false ? [] : (h?.modelWindows ?? [])
    .filter((m) => m.isActive && ['warning', 'critical'].includes(m.severity));
  return [...over, ...hot].sort((a, b) => time(b.resetsAt) - time(a.resetsAt))[0] ?? null;
}

function whyLimit(limit, reason) {
  const kept = isNum(limit?.reservePct) && limit.reservePct < 100 ? ` to your ${100 - limit.reservePct}% reserve` : '';
  if (limit?.key === 'five_hour') return `The 5-hour window is used up${kept}.`;
  if (limit?.key === 'seven_day') return `The week is used up${kept}.`;
  const name = limit?.scopeModel ?? limit?.kind ?? reason.bucket;
  const percent = limit?.percent ?? reason.percent ?? reason.usedPct;
  return name ? `Claude warns about the ${name} limit${isNum(percent) ? `, ${Math.round(percent)}% is used` : ''}.` : 'The budget is used up.';
}

/** {title, big, text, rows, more, link}: `big` with its text, or up to three `rows`. */
export function nextCard({ next, overview = null, now }) {
  const say = (big, text, link = null) => ({ title: 'Next', big, text, rows: [], more: null, link });
  const beads = next.startsWhenRoom;
  const { pause, budget } = next.blockedBy ?? {};

  if (daemonFault(overview, now)) return say('Nothing starts', 'Claude does not start on this Mac.');
  if (pause) {
    return say(pause.until ? `Goes on ${mid(pause.until, now)}` : 'Nothing starts',
      `LaunchBox is paused${pause.mode === 'hold' ? '. You can still start a job yourself' : ''}.`);
  }
  if (budget) {
    const last = lastLimit(overview?.headroom);
    const until = last?.resetsAt;
    return say(until ? `Waits until ${mid(until, now).replace(/^today /, '')}` : 'Waits for the reset',
      `${whyLimit(last, budget)}${until ? ` It resets then${beads ? `, and ${plural(beads, 'bead')} will start` : ''}.` : ''}`);
  }

  // A start with no time waits for a reset that is not known yet. It is due, so it counts.
  const soon = next.fires.filter((f) => time(f.at) - now <= NEXT_MS);
  if (soon.length) {
    const timed = soon.filter((f) => f.at);
    const rest = soon.length - ROWS;
    const more = [
      rest > 0 ? `${rest} more${timed.length === soon.length ? ` by ${hm(timed.at(-1).at)}` : ''}` : '',
      beads ? `${plural(beads, 'bead starts', 'beads start')} as soon as there is room` : '',
    ].filter(Boolean).join('. ');
    return {
      title: 'The next 10 hours', big: null, text: null, link: null, more: more || null,
      rows: soon.slice(0, ROWS).map((f) => ({
        jobId: f.jobId, name: f.jobName,
        at: f.at ? hm(f.at) : 'reset',
        // Its own headroom limit can hold back one job while the others start.
        note: f.admitted === false ? 'waits for budget' : f.at ? ahead(time(f.at) - now) : 'time not known',
      })),
    };
  }
  if (beads) {
    return say(`${plural(beads, 'bead')} will start by ${beads === 1 ? 'itself' : 'themselves'}`,
      'As soon as there is room, one at a time in each project.');
  }
  const later = [...next.fires, ...(overview?.next24h?.beyond ?? [])].filter((f) => f.at)[0];
  if (later) return say('Nothing starts in the next 10 hours', `Next up: ${later.jobName}, ${mid(later.at, now)}.`);
  const marked = next.readyBeads;
  const why = marked
    ? `, and ${marked === 1 ? 'the one bead' : `none of the ${marked} beads`} you gave to LaunchBox ${marked === 1 ? 'cannot' : 'can'} start without you`
    : ', and no ready bead is marked for LaunchBox';
  const projects = overview?.automation?.projects?.length;
  return say('Nothing will start by itself', `${overview ? 'No job is switched on' : 'No job starts in the next 24 hours'}${why}.`,
    projects ? { href: '#projects', text: marked ? 'See projects' : 'Pick beads' } : { href: '#jobs', text: 'See jobs' });
}

// ---- the budget -------------------------------------------------------------
/** The dial is the 5-hour window. `kept` is the reserve, `used + free + kept` is 100. */
export function dialModel(h) {
  const five = windowOf(h, 'five_hour');
  const wk = windowOf(h, 'seven_day');
  const has = (w) => !!w && !w.unknown && isNum(w.percent);
  const on = !!h?.guard?.enforcing;
  const week = h?.available && has(wk)
    ? { text: `${Math.round(wk.percent)}%`, width: clamp(wk.percent), line: on ? clamp(wk.reservePct) : null, warn: wk.percent >= wk.warnPct }
    : { text: 'not known', width: null, line: null, warn: false };
  if (!h?.available || !has(five)) {
    const say = 'LaunchBox starts work without this limit';
    return {
      known: false, used: null, kept: 0, big: 'Not known', small: h?.asOf ? `last try ${hm(h.asOf)}` : 'not read yet',
      say, label: `Not known. ${say}`, week,
    };
  }
  const used = clamp(five.percent);
  const kept = on ? 100 - clamp(five.reservePct) : 0;
  const free = Math.max(0, 100 - used - kept);
  const big = fmtPct(free);
  const small = !five.resetsAt ? 'free' : `${free ? 'free until' : 'free, resets'} ${hm(five.resetsAt)}`;
  const say = `${fmtPct(used)} used${h.stale ? ' at the last good reading' : kept ? `, ${Math.round(kept)}% kept for you` : ', nothing is kept for you'}`;
  return { known: true, used, kept, big, small, say, label: `${big} ${small}, ${say}`, week };
}

// ---- running now ------------------------------------------------------------
export function runningRows(overview, now) {
  const stopping = new Set(overview?.pause?.stopping ?? []);
  return (overview?.running?.runs ?? []).map((r) => ({
    runId: r.runId,
    name: r.jobName,
    took: r.startedAt ? took(now - Date.parse(r.startedAt)) : '',
    note: stopping.has(r.runId) ? 'It finishes its step, then stops' : '',
  }));
}

// ---- what LaunchBox used ----------------------------------------------------
const share = (n) => (n < 0.1 ? '<0.1%' : `${n.toFixed(1)}%`);

/** The last seven days by project, in % of the weekly window. null: nothing to show. */
export function spendRows(spend) {
  const last7 = spend?.last7;
  const rows = (last7?.byProject ?? []).filter((p) => p.pct > 0).map((p) => ({ name: p.name ?? p.projectId, pct: p.pct }));
  // The total also has the jobs that belong to no project.
  const rest = (last7?.pct ?? 0) - rows.reduce((sum, r) => sum + r.pct, 0);
  if (rest >= 0.05) rows.push({ name: rows.length ? 'Other jobs' : 'Jobs', pct: rest });
  if (!rows.length) return null;
  return { total: share(rows.reduce((sum, r) => sum + r.pct, 0)), rows: rows.map((r) => ({ ...r, text: share(r.pct) })) };
}
