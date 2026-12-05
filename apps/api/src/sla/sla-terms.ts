import {
  SLA_WEEKDAYS,
  type SlaCalendar,
  type SlaCalendarInput,
  type SlaPolicy,
  type SlaTarget,
  type TicketSla,
} from "@helpharbor/contracts";
import { addBusinessMinutes, type BusinessCalendar } from "@helpharbor/sla-engine";
import type { SlaCalendarDoc, SlaPolicyDoc, SlaTargetDoc, TicketSlaDoc } from "../database/documents";
import { slaTargetsOf, withStartedClocks } from "./sla-clocks";

/** The fields that make up a calendar's content, in a canonical form (windows by start, holidays sorted). */
export type CalendarContent = Pick<SlaCalendarDoc, "timeZone" | "weekly" | "holidays">;

export function normalizeCalendar(input: SlaCalendarInput): CalendarContent {
  const weekly = Object.fromEntries(
    SLA_WEEKDAYS.map((day) => [
      day,
      [...input.weekly[day]].sort((a, b) => a.start.localeCompare(b.start)).map((w) => ({ start: w.start, end: w.end })),
    ]),
  ) as CalendarContent["weekly"];
  return { timeZone: input.timeZone, weekly, holidays: [...input.holidays].sort() };
}

export function sameCalendar(a: CalendarContent, b: CalendarContent): boolean {
  const canonical = (c: CalendarContent) => JSON.stringify([c.timeZone, SLA_WEEKDAYS.map((d) => c.weekly[d]), c.holidays]);
  return canonical(a) === canonical(b);
}

export function toEngineCalendar(doc: CalendarContent): BusinessCalendar {
  return { timeZone: doc.timeZone, weekly: doc.weekly, holidays: doc.holidays };
}

export function toSlaCalendar(doc: SlaCalendarDoc): SlaCalendar {
  return {
    version: doc.version,
    timeZone: doc.timeZone,
    weekly: normalizeCalendar({ timeZone: doc.timeZone, weekly: doc.weekly, holidays: doc.holidays }).weekly,
    holidays: doc.holidays,
    createdAt: doc.createdAt.toISOString(),
  };
}

export function toSlaPolicy(doc: SlaPolicyDoc): SlaPolicy {
  return {
    priority: doc.priority,
    version: doc.version,
    firstResponseMins: doc.firstResponseMins,
    resolutionMins: doc.resolutionMins,
    createdAt: doc.createdAt.toISOString(),
  };
}

/**
 * The SLA terms for a ticket received at `startedAt`: both targets counted in
 * business minutes on the calendar version in force. Pure; the caller supplies
 * the versions it read.
 */
export function ticketSlaTerms(calendar: SlaCalendarDoc, policy: SlaPolicyDoc, startedAt: Date): TicketSlaDoc {
  const engineCalendar = toEngineCalendar(calendar);
  return withStartedClocks({
    priority: policy.priority,
    policyVersion: policy.version,
    calendarVersion: calendar.version,
    firstResponseMins: policy.firstResponseMins,
    resolutionMins: policy.resolutionMins,
    startedAt,
    firstResponseDueAt: addBusinessMinutes(engineCalendar, startedAt, policy.firstResponseMins),
    resolutionDueAt: addBusinessMinutes(engineCalendar, startedAt, policy.resolutionMins),
  });
}

function toSlaTarget(doc: SlaTargetDoc): SlaTarget {
  return {
    targetMins: doc.targetMins,
    state: doc.clock.state,
    consumedMs: doc.clock.consumedMs,
    since: doc.clock.since.toISOString(),
    dueAt: doc.dueAt?.toISOString() ?? null,
  };
}

export function toTicketSla(doc: TicketSlaDoc): TicketSla {
  const targets = slaTargetsOf(doc);
  return {
    priority: doc.priority,
    policyVersion: doc.policyVersion,
    calendarVersion: doc.calendarVersion,
    firstResponseMins: doc.firstResponseMins,
    resolutionMins: doc.resolutionMins,
    startedAt: doc.startedAt.toISOString(),
    firstResponseDueAt: doc.firstResponseDueAt.toISOString(),
    resolutionDueAt: doc.resolutionDueAt.toISOString(),
    firstResponse: toSlaTarget(targets.firstResponse),
    resolution: toSlaTarget(targets.resolution),
  };
}
