import { SLA_TARGETS, type SlaTargetName, type TicketStatus } from "@helpharbor/contracts";
import {
  type CalendarInput,
  type SlaClock,
  pauseClock,
  restartClock,
  resumeClock,
  startClock,
  stopClock,
  targetStatus,
} from "@helpharbor/sla-engine";
import type { SlaClockDoc, SlaPolicyDoc, SlaTargetDoc, TicketSlaDoc } from "../database/documents";

/**
 * How ticket changes move the SLA clocks. Pure: callers pass the ticket's own
 * calendar version and the instant of the change, and store the result in the
 * same transaction as the change.
 *
 * - pending_customer / on_hold pause every running target; new / open resume them.
 * - The first public agent reply stops the first-response target.
 * - solved stops both targets; reopening (solved → open) runs the resolution
 *   target again with the time already used (first response stays stopped).
 *   closed stops both for good.
 */
export type SlaChange =
  | { kind: "status"; from: TicketStatus; to: TicketStatus }
  | { kind: "first_public_reply" };

export interface Breach {
  target: SlaTargetName;
  targetMins: number;
  breachedAt: Date;
}

export interface SlaAdvance {
  sla: TicketSlaDoc;
  /** Targets found missed at this instant that had not been recorded yet. */
  breaches: Breach[];
  /** Value for the ticket's `slaNextCheckAt`. */
  nextCheckAt: Date | null;
}

const PAUSED: readonly TicketStatus[] = ["pending_customer", "on_hold"];

export function toEngineClock(doc: SlaClockDoc): SlaClock {
  switch (doc.state) {
    case "running":
      return { state: "running", consumedMs: doc.consumedMs, runningSince: doc.since };
    case "paused":
      return { state: "paused", consumedMs: doc.consumedMs, pausedAt: doc.since };
    case "stopped":
      return { state: "stopped", consumedMs: doc.consumedMs, stoppedAt: doc.since };
  }
}

export function toClockDoc(clock: SlaClock): SlaClockDoc {
  const since = clock.state === "running" ? clock.runningSince : clock.state === "paused" ? clock.pausedAt : clock.stoppedAt;
  return { state: clock.state, consumedMs: Math.round(clock.consumedMs), since };
}

function freshTarget(targetMins: number, startedAt: Date, dueAt: Date): SlaTargetDoc {
  return { targetMins, clock: toClockDoc(startClock(startedAt)), dueAt, breachedAt: null };
}

/**
 * The live targets of a ticket. Tickets stored before clocks existed get
 * running clocks from `startedAt`, which is what their stored due times assumed.
 */
export function slaTargetsOf(sla: TicketSlaDoc): Record<SlaTargetName, SlaTargetDoc> {
  return {
    firstResponse: sla.firstResponse ?? freshTarget(sla.firstResponseMins, sla.startedAt, sla.firstResponseDueAt),
    resolution: sla.resolution ?? freshTarget(sla.resolutionMins, sla.startedAt, sla.resolutionDueAt),
  };
}

/** Clocks for a ticket received at `startedAt` with the given terms. */
export function withStartedClocks(terms: TicketSlaDoc): TicketSlaDoc {
  return { ...terms, ...slaTargetsOf({ ...terms, firstResponse: undefined, resolution: undefined }) };
}

function dueAtOf(calendar: CalendarInput, target: SlaTargetDoc, at: Date): Date | null {
  if (target.clock.state !== "running") return null;
  return targetStatus(calendar, toEngineClock(target.clock), target.targetMins, at).dueAt;
}

/** Earliest due time of a running target that has not been recorded as breached. */
export function nextCheckAt(targets: Record<SlaTargetName, SlaTargetDoc>): Date | null {
  let next: Date | null = null;
  for (const name of SLA_TARGETS) {
    const target = targets[name];
    if (target.clock.state !== "running" || target.breachedAt) continue;
    // No due time while running means the target is already used up: check it right away.
    const at = target.dueAt ?? target.clock.since;
    if (!next || at.getTime() < next.getTime()) next = at;
  }
  return next;
}

/**
 * Records targets missed by `at` (before any change at `at` is applied). The
 * breach instant is the due time the target had; a target already over its
 * limit without one (used up in an earlier stretch) counts from `at`.
 */
function detectBreaches(
  calendar: CalendarInput,
  targets: Record<SlaTargetName, SlaTargetDoc>,
  at: Date,
  /** Count every breach found from `at` (targets that did not apply before `at`). */
  fromAt = false,
): { targets: Record<SlaTargetName, SlaTargetDoc>; breaches: Breach[] } {
  const breaches: Breach[] = [];
  const next = { ...targets };
  for (const name of SLA_TARGETS) {
    const target = targets[name];
    if (target.breachedAt) continue;
    const status = targetStatus(calendar, toEngineClock(target.clock), target.targetMins, at);
    if (!status.breached) continue;
    const breachedAt = !fromAt && target.dueAt && target.dueAt.getTime() <= at.getTime() ? target.dueAt : at;
    next[name] = { ...target, breachedAt };
    breaches.push({ target: name, targetMins: target.targetMins, breachedAt });
  }
  return { targets: next, breaches };
}

function moveClock(calendar: CalendarInput, name: SlaTargetName, clock: SlaClock, change: SlaChange, at: Date): SlaClock {
  if (change.kind === "first_public_reply") {
    return name === "firstResponse" ? stopClock(calendar, clock, at) : clock;
  }
  const { from, to } = change;
  if (to === "closed" || to === "solved") return stopClock(calendar, clock, at);
  if (PAUSED.includes(to)) return clock.state === "running" ? pauseClock(calendar, clock, at) : clock;
  // new / open
  if (clock.state === "paused") return resumeClock(clock, at);
  // Reopening runs resolution again; first response stays stopped (solving ended it).
  if (clock.state === "stopped" && name === "resolution" && from === "solved") return restartClock(clock, at);
  return clock;
}

/** Applies ticket changes made at `at`, in order, after recording breaches that happened before them. */
export function advanceSla(calendar: CalendarInput, sla: TicketSlaDoc, changes: readonly SlaChange[], at: Date): SlaAdvance {
  const detected = detectBreaches(calendar, slaTargetsOf(sla), at);
  const targets = { ...detected.targets };
  for (const name of SLA_TARGETS) {
    let clock = toEngineClock(targets[name].clock);
    for (const change of changes) clock = moveClock(calendar, name, clock, change, at);
    const moved = { ...targets[name], clock: toClockDoc(clock) };
    targets[name] = { ...moved, dueAt: dueAtOf(calendar, moved, at) };
  }
  return { sla: { ...sla, ...targets }, breaches: detected.breaches, nextCheckAt: nextCheckAt(targets) };
}

/** Breaches that happened by `at` without any ticket change (the breach-check job). */
export function checkSla(calendar: CalendarInput, sla: TicketSlaDoc, at: Date): SlaAdvance {
  return advanceSla(calendar, sla, [], at);
}

/**
 * A priority change: the ticket moves to the new priority's current policy.
 * Business time already used is kept, recorded breaches stay recorded, and the
 * calendar version does not change.
 */
export function retargetSla(calendar: CalendarInput, sla: TicketSlaDoc, policy: SlaPolicyDoc, at: Date): SlaAdvance {
  const detected = detectBreaches(calendar, slaTargetsOf(sla), at);
  const mins: Record<SlaTargetName, number> = {
    firstResponse: policy.firstResponseMins,
    resolution: policy.resolutionMins,
  };
  const retargeted = { ...detected.targets };
  for (const name of SLA_TARGETS) {
    const moved = { ...retargeted[name], targetMins: mins[name] };
    retargeted[name] = { ...moved, dueAt: dueAtOf(calendar, moved, at) };
  }
  // A shorter target may already be used up: that breach happens now.
  const after = detectBreaches(calendar, retargeted, at, true);
  const targets = after.targets;
  return {
    sla: {
      ...sla,
      ...targets,
      priority: policy.priority,
      policyVersion: policy.version,
      firstResponseMins: policy.firstResponseMins,
      resolutionMins: policy.resolutionMins,
    },
    breaches: [...detected.breaches, ...after.breaches],
    nextCheckAt: nextCheckAt(targets),
  };
}
