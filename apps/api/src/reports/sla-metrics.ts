import { createHash } from "node:crypto";
import {
  SLA_TARGETS,
  reportEpochDay,
  type DurationStats,
  type SlaBreachCounts,
  type SlaTargetName,
  type TicketEventType,
} from "@helpharbor/contracts";
import { formatLocalDate, fromEpochDay, instantOfWallTime, localDateOf } from "@helpharbor/sla-engine";

/**
 * SLA report metrics, computed from the append-only ticket event log only
 * (never from the mutable ticket documents), so a report can always be
 * recomputed and a stored rollup checked against it. Pure: no I/O.
 *
 * Definitions (`docs/reports/metrics.md`, metrics version 1):
 * - received: the `ticket.created` event;
 * - first response: the earliest `message.sent` (public agent reply);
 * - resolution: the earliest `ticket.status_changed` to `solved` (a reopened
 *   ticket keeps its first resolution);
 * - breach: an `sla.breached` event, counted on the day its target ran out.
 * Durations are wall-clock seconds from "received", whole seconds, never
 * negative. A ticket received before the report period still counts on the
 * day it was answered or solved.
 */

/** Event types the report reads; anything else in the log is ignored. */
export const REPORT_EVENT_TYPES = ["ticket.created", "message.sent", "ticket.status_changed", "sla.breached"] as const satisfies readonly TicketEventType[];

/** The part of a `ticket_events` row the metrics need; `to` is `payload.to`. */
export interface ReportEvent {
  ticketId: string;
  type: TicketEventType;
  at: Date;
  to?: unknown;
}

export interface TicketFacts {
  ticketId: string;
  receivedAt: Date | null;
  firstRespondedAt: Date | null;
  firstSolvedAt: Date | null;
  /** At most one per target (the earliest, should the log ever hold two). */
  breaches: { target: SlaTargetName; at: Date }[];
}

/** One local day of metrics, in the form stored by the daily rollups. */
export interface DayMetrics {
  date: string;
  ticketsCreated: number;
  /** Ascending. */
  firstResponseSecs: number[];
  /** Ascending. */
  resolutionSecs: number[];
  breaches: SlaBreachCounts;
}

const earlier = (a: Date | null, b: Date): Date => (a === null || b.getTime() < a.getTime() ? b : a);

export function ticketFacts(events: Iterable<ReportEvent>): Map<string, TicketFacts> {
  const facts = new Map<string, TicketFacts>();
  const breachAt = new Map<string, Map<SlaTargetName, Date>>();
  for (const event of events) {
    let fact = facts.get(event.ticketId);
    if (!fact) {
      fact = { ticketId: event.ticketId, receivedAt: null, firstRespondedAt: null, firstSolvedAt: null, breaches: [] };
      facts.set(event.ticketId, fact);
    }
    switch (event.type) {
      case "ticket.created":
        fact.receivedAt = earlier(fact.receivedAt, event.at);
        break;
      case "message.sent":
        fact.firstRespondedAt = earlier(fact.firstRespondedAt, event.at);
        break;
      case "ticket.status_changed":
        if (event.to === "solved") fact.firstSolvedAt = earlier(fact.firstSolvedAt, event.at);
        break;
      case "sla.breached": {
        const target = event.to;
        if (typeof target !== "string" || !(SLA_TARGETS as readonly string[]).includes(target)) break;
        const perTicket = breachAt.get(event.ticketId) ?? new Map<SlaTargetName, Date>();
        perTicket.set(target as SlaTargetName, earlier(perTicket.get(target as SlaTargetName) ?? null, event.at));
        breachAt.set(event.ticketId, perTicket);
        break;
      }
      default:
        break;
    }
  }
  for (const [ticketId, perTicket] of breachAt) {
    facts.get(ticketId)!.breaches = SLA_TARGETS.filter((t) => perTicket.has(t)).map((target) => ({ target, at: perTicket.get(target)! }));
  }
  return facts;
}

/** The workspace-local date of an instant, `YYYY-MM-DD`. */
export function localDay(timeZone: string, at: Date): string {
  return formatLocalDate(localDateOf(timeZone, at.getTime()));
}

/** Every date from `from` to `to`, both included. */
export function datesBetween(from: string, to: string): string[] {
  const first = reportEpochDay(from);
  const last = reportEpochDay(to);
  if (first === null || last === null) throw new RangeError(`invalid report period ${from} … ${to}`);
  const dates: string[] = [];
  for (let day = first; day <= last; day += 1) dates.push(formatLocalDate(fromEpochDay(day)));
  return dates;
}

export function shiftDate(date: string, days: number): string {
  const day = reportEpochDay(date);
  if (day === null) throw new RangeError(`invalid date ${date}`);
  return formatLocalDate(fromEpochDay(day + days));
}

/** Local midnight to the next local midnight (23 or 25 hours on clock-change days). */
export function dayBounds(timeZone: string, date: string): { start: Date; end: Date } {
  const day = reportEpochDay(date);
  if (day === null) throw new RangeError(`invalid date ${date}`);
  return {
    start: new Date(instantOfWallTime(timeZone, fromEpochDay(day), 0)),
    end: new Date(instantOfWallTime(timeZone, fromEpochDay(day + 1), 0)),
  };
}

const elapsedSecs = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / 1000));

/** Metrics for every date from `from` to `to`; facts outside the period are ignored. */
export function dailyMetrics(facts: Iterable<TicketFacts>, timeZone: string, from: string, to: string): DayMetrics[] {
  const days = new Map(
    datesBetween(from, to).map((date) => [
      date,
      { date, ticketsCreated: 0, firstResponseSecs: [], resolutionSecs: [], breaches: { firstResponse: 0, resolution: 0 } } as DayMetrics,
    ]),
  );
  const dayOf = (at: Date) => days.get(localDay(timeZone, at));
  for (const fact of facts) {
    if (fact.receivedAt) {
      const created = dayOf(fact.receivedAt);
      if (created) created.ticketsCreated += 1;
      if (fact.firstRespondedAt) dayOf(fact.firstRespondedAt)?.firstResponseSecs.push(elapsedSecs(fact.receivedAt, fact.firstRespondedAt));
      if (fact.firstSolvedAt) dayOf(fact.firstSolvedAt)?.resolutionSecs.push(elapsedSecs(fact.receivedAt, fact.firstSolvedAt));
    }
    for (const breach of fact.breaches) {
      const day = dayOf(breach.at);
      if (day) day.breaches[breach.target] += 1;
    }
  }
  for (const day of days.values()) {
    day.firstResponseSecs.sort((a, b) => a - b);
    day.resolutionSecs.sort((a, b) => a - b);
  }
  return [...days.values()];
}

/** Nearest-rank percentile of an ascending list (the smallest value with at least `p` of the values at or below it). */
export function nearestRank(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

const toMinutes = (secs: number | null) => (secs === null ? null : Math.round(secs / 6) / 10);

export function durationStats(sortedSecs: readonly number[]): DurationStats {
  return {
    count: sortedSecs.length,
    medianMins: toMinutes(nearestRank(sortedSecs, 0.5)),
    p90Mins: toMinutes(nearestRank(sortedSecs, 0.9)),
  };
}

/** Merges ascending lists into one ascending list. */
export function mergeSorted(lists: readonly (readonly number[])[]): number[] {
  return lists.flat().sort((a, b) => a - b);
}

/** SHA-256 over the metric values of a day; equal digests mean equal metrics. */
export function metricsDigest(day: DayMetrics): string {
  const canonical = JSON.stringify([day.date, day.ticketsCreated, day.firstResponseSecs, day.resolutionSecs, day.breaches.firstResponse, day.breaches.resolution]);
  return createHash("sha256").update(canonical).digest("hex");
}

/** Names of the fields in which two versions of the same day differ. */
export function metricDifferences(stored: DayMetrics, live: DayMetrics): string[] {
  const differences: string[] = [];
  const sameList = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((v, i) => v === b[i]);
  if (stored.ticketsCreated !== live.ticketsCreated) differences.push("ticketsCreated");
  if (!sameList(stored.firstResponseSecs, live.firstResponseSecs)) differences.push("firstResponse");
  if (!sameList(stored.resolutionSecs, live.resolutionSecs)) differences.push("resolution");
  for (const target of SLA_TARGETS) {
    if (stored.breaches[target] !== live.breaches[target]) differences.push(`breaches.${target}`);
  }
  return differences;
}
