import { KB_GAP_GROUPS_MAX, KB_GAP_LABEL_TERMS, KB_GAP_SAMPLE_TICKETS, type KbGapGroup } from "@helpharbor/contracts";

/**
 * Groups "the knowledge base had no answer" signals into topics. Pure and
 * deterministic: the same signals always give the same groups.
 *
 * A signal is a no-coverage draft (its stored query terms) or one question a
 * written draft could not answer from its sources (that question's terms).
 * Signals are taken oldest first; each joins the existing group whose label
 * (its ten most frequent terms) it shares most terms with — at least two (one
 * when either side has only one), and either three or half of the smaller
 * set — or starts a new group. Ties between equally frequent terms keep the
 * order they were first seen in, which puts a ticket's subject first.
 */

/**
 * Words that `maskPii` puts in place of personal data (`[email]`, `[card]`,
 * `[phone]`). They say nothing about the topic, so they never label a gap —
 * which also drops a genuine "email" or "phone" topic (known limit).
 */
const MASK_TERMS = new Set(["email", "card", "phone"]);
/** Label terms a new signal is compared with. */
const MATCH_TERMS = 10;
/** Terms kept per signal. */
const SIGNAL_TERMS_MAX = 20;

export interface GapSignal {
  kind: "no_coverage" | "unanswered";
  ticketId: string;
  ticketNumber: number | null;
  at: Date;
  terms: readonly string[];
}

/** Usable topic terms: unique, without digits (order numbers, versions) and without mask placeholders. */
export function gapTerms(terms: readonly string[]): string[] {
  const kept: string[] = [];
  for (const term of terms) {
    if (/\d/.test(term) || MASK_TERMS.has(term) || kept.includes(term)) continue;
    kept.push(term);
    if (kept.length === SIGNAL_TERMS_MAX) break;
  }
  return kept;
}

interface Group {
  termCounts: Map<string, number>;
  label: string[];
  tickets: Map<string, { number: number | null; lastAt: number }>;
  noCoverage: number;
  unanswered: number;
  first: number;
  last: number;
}

/** Most frequent first; equally frequent terms in the order they were first seen (a `Map` keeps insertion order, and the sort is stable). */
function topTerms(counts: Map<string, number>, n: number): string[] {
  return [...counts.entries()]
    .sort(([, ca], [, cb]) => cb - ca)
    .slice(0, n)
    .map(([term]) => term);
}

/** How well a signal fits a group label: [shared terms, share of the smaller set], or null when it doesn't fit. */
function fit(terms: readonly string[], label: readonly string[]): [number, number] | null {
  const labelSet = new Set(label);
  const shared = terms.filter((t) => labelSet.has(t)).length;
  const smaller = Math.min(terms.length, label.length);
  if (shared === 0 || shared < Math.min(2, smaller)) return null;
  if (shared < 3 && shared * 2 < smaller) return null;
  return [shared, shared / smaller];
}

export function groupKbGaps(signals: readonly GapSignal[]): { groups: KbGapGroup[]; ungrouped: number } {
  const ordered = [...signals].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || (a.ticketId < b.ticketId ? -1 : a.ticketId > b.ticketId ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
  );
  const groups: Group[] = [];
  let ungrouped = 0;
  for (const signal of ordered) {
    const terms = gapTerms(signal.terms);
    if (terms.length === 0) {
      ungrouped += 1;
      continue;
    }
    let best: { group: Group; score: [number, number] } | null = null;
    for (const group of groups) {
      const score = fit(terms, group.label);
      if (score && (!best || score[0] > best.score[0] || (score[0] === best.score[0] && score[1] > best.score[1]))) best = { group, score };
    }
    const at = signal.at.getTime();
    const group: Group =
      best?.group ??
      (() => {
        const created: Group = { termCounts: new Map(), label: [], tickets: new Map(), noCoverage: 0, unanswered: 0, first: at, last: at };
        groups.push(created);
        return created;
      })();
    for (const term of terms) group.termCounts.set(term, (group.termCounts.get(term) ?? 0) + 1);
    group.label = topTerms(group.termCounts, MATCH_TERMS);
    const ticket = group.tickets.get(signal.ticketId);
    group.tickets.set(signal.ticketId, { number: signal.ticketNumber ?? ticket?.number ?? null, lastAt: Math.max(at, ticket?.lastAt ?? at) });
    if (signal.kind === "no_coverage") group.noCoverage += 1;
    else group.unanswered += 1;
    group.first = Math.min(group.first, at);
    group.last = Math.max(group.last, at);
  }

  const result = groups.map((group): KbGapGroup => ({
    terms: topTerms(group.termCounts, KB_GAP_LABEL_TERMS),
    tickets: group.tickets.size,
    noCoverage: group.noCoverage,
    unanswered: group.unanswered,
    firstSeenAt: new Date(group.first).toISOString(),
    lastSeenAt: new Date(group.last).toISOString(),
    ticketNumbers: [...group.tickets.values()]
      .filter((t): t is { number: number; lastAt: number } => t.number !== null)
      .sort((a, b) => b.lastAt - a.lastAt || b.number - a.number)
      .slice(0, KB_GAP_SAMPLE_TICKETS)
      .map((t) => t.number),
  }));
  result.sort(
    (a, b) =>
      b.tickets - a.tickets ||
      b.noCoverage + b.unanswered - (a.noCoverage + a.unanswered) ||
      b.lastSeenAt.localeCompare(a.lastSeenAt) ||
      a.terms[0]!.localeCompare(b.terms[0]!),
  );
  return { groups: result.slice(0, KB_GAP_GROUPS_MAX), ungrouped };
}
