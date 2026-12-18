// Pure wording for merge triage (phase 1, shadow). No DOM here: the pages call
// these and put the strings into nodes built with el(). The reasons that feed
// ruleLine come from a model reading branch text, so they are only ever text.

const MODES = { off: 'off', shadow: 'shadow (votes only)', live: 'live' };

export function modeLabel(mode) {
  return MODES[mode] ?? String(mode ?? 'unknown');
}

const SHADOW_VOTE = {
  auto: 'Shadow: would have auto-merged',
  quick: 'Shadow: would have asked for your OK',
  full: 'Shadow: would have sent it to review',
};

export function outcomeLabel(triage) {
  if (triage?.state === 'triaging') return 'Triage in progress';
  switch (triage?.outcome) {
    case 'shadow': return SHADOW_VOTE[triage.vote] ?? 'Triage: unknown';
    case 'waiting': return 'Waits for your OK';
    case 'review': return 'Needs a full review';
    case 'auto-merged': return 'Merged automatically';
    default: return 'Triage: unknown';
  }
}

/** The line a row carries: the outcome, then ` — ` and the first reason if any. */
export function triageLine(triage) {
  const first = triage?.reasons?.[0];
  return first ? `${outcomeLabel(triage)} — ${first}` : outcomeLabel(triage);
}

export function ruleLine({ n, reason }) {
  return reason ? `Rule ${n}: ${reason}` : `Rule ${n} failed`;
}

/** Does the owner's action match the vote? A full review can end either way. */
export function agreement(vote, ownerAction) {
  if (ownerAction === 'waiting') return 'open';
  if (vote === 'auto' || vote === 'quick') {
    if (ownerAction === 'merged' || ownerAction === 'auto-merged') return 'agrees';
    if (ownerAction === 'discarded') return 'differs';
    return 'open';
  }
  if (vote === 'full') return ownerAction === 'discarded' ? 'agrees' : 'open';
  return 'open';
}

/** Word the Agree? column shows; `open` has no verdict yet, so a dash. */
export function agreementLabel(value) {
  return value === 'agrees' || value === 'differs' ? value : '—';
}

/**
 * The lines a "Triage reasons" disclosure shows: reasons first, then one
 * `Rule n: ...` per failed rule. When the rules sent a branch to review the
 * vote's reasons are the failed rules' reasons, so a reason that equals one is
 * left out (the rule line carries it).
 */
export function reasonLines(triage) {
  const rules = triage?.failedRules ?? [];
  const ruleReasons = new Set(rules.map((r) => r.reason).filter(Boolean));
  const reasons = (triage?.reasons ?? []).filter((r) => !ruleReasons.has(r));
  return [...reasons, ...rules.map(ruleLine)];
}
