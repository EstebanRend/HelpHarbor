import { addBusinessMs, businessMsBetween, type CalendarInput, MAX_TARGET_MINUTES } from "./business-time";
import { MINUTE_MS } from "./time-zone";

/**
 * One ticket's SLA clock. Business time accumulates only while `running`;
 * `consumedMs` holds what was used before the current running stretch.
 * Every change returns a new object.
 */
export type SlaClock =
  | { state: "running"; consumedMs: number; runningSince: Date }
  | { state: "paused"; consumedMs: number; pausedAt: Date }
  | { state: "stopped"; consumedMs: number; stoppedAt: Date };

export class ClockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClockError";
  }
}

function lastChange(clock: SlaClock): Date {
  return clock.state === "running" ? clock.runningSince : clock.state === "paused" ? clock.pausedAt : clock.stoppedAt;
}

function assertNotBefore(clock: SlaClock, at: Date): void {
  if (!Number.isFinite(at.getTime())) throw new ClockError("invalid instant");
  if (at.getTime() < lastChange(clock).getTime()) {
    throw new ClockError("clock changes must be applied in time order");
  }
}

/** A running clock with nothing consumed, e.g. when a ticket is received. */
export function startClock(at: Date): SlaClock {
  if (!Number.isFinite(at.getTime())) throw new ClockError("invalid instant");
  return { state: "running", consumedMs: 0, runningSince: at };
}

/** Business time used up to `at`, including the current running stretch. */
export function consumedMsAt(calendar: CalendarInput, clock: SlaClock, at: Date): number {
  if (clock.state !== "running") return clock.consumedMs;
  assertNotBefore(clock, at);
  return clock.consumedMs + businessMsBetween(calendar, clock.runningSince.getTime(), at.getTime());
}

/** Running → paused (status moved to `pending_customer` or `on_hold`). Pausing a paused clock is a no-op. */
export function pauseClock(calendar: CalendarInput, clock: SlaClock, at: Date): SlaClock {
  if (clock.state === "paused") return clock;
  if (clock.state === "stopped") throw new ClockError("a stopped clock cannot be paused");
  return { state: "paused", consumedMs: consumedMsAt(calendar, clock, at), pausedAt: at };
}

/** Paused → running (customer reply or reopen). Resuming a running clock is a no-op. */
export function resumeClock(clock: SlaClock, at: Date): SlaClock {
  if (clock.state === "running") return clock;
  if (clock.state === "stopped") throw new ClockError("a stopped clock cannot be resumed");
  assertNotBefore(clock, at);
  return { state: "running", consumedMs: clock.consumedMs, runningSince: at };
}

/** Stops for good (target met, e.g. the ticket is solved); consumed time is frozen. */
export function stopClock(calendar: CalendarInput, clock: SlaClock, at: Date): SlaClock {
  if (clock.state === "stopped") return clock;
  const consumedMs = clock.state === "running" ? consumedMsAt(calendar, clock, at) : clock.consumedMs;
  assertNotBefore(clock, at);
  return { state: "stopped", consumedMs, stoppedAt: at };
}

/** Reopens a stopped clock: it runs again from `at` and keeps the time already consumed. */
export function restartClock(clock: SlaClock, at: Date): SlaClock {
  if (clock.state !== "stopped") return clock;
  assertNotBefore(clock, at);
  return { state: "running", consumedMs: clock.consumedMs, runningSince: at };
}

export interface TargetStatus {
  state: SlaClock["state"];
  targetMinutes: number;
  consumedMs: number;
  /** Negative once the target is exceeded. */
  remainingMs: number;
  /**
   * When the target is (or was) reached on a running clock. Null while paused
   * or stopped (unknown until it runs again / no longer due), and for a
   * running clock whose target was already exceeded before the current stretch.
   */
  dueAt: Date | null;
  /** More business time consumed than the target allows, or a running clock past its due time (e.g. due 18:00, now 18:30 after closing). */
  breached: boolean;
}

/** Where a clock stands against one target (in business minutes) at instant `at`. */
export function targetStatus(calendar: CalendarInput, clock: SlaClock, targetMinutes: number, at: Date): TargetStatus {
  if (!Number.isInteger(targetMinutes) || targetMinutes < 1 || targetMinutes > MAX_TARGET_MINUTES) {
    throw new RangeError(`target must be a whole number of minutes between 1 and ${MAX_TARGET_MINUTES}`);
  }
  const targetMs = targetMinutes * MINUTE_MS;
  const consumedMs = consumedMsAt(calendar, clock, at);
  let dueAt: Date | null = null;
  if (clock.state === "running" && clock.consumedMs < targetMs) {
    dueAt = new Date(addBusinessMs(calendar, clock.runningSince.getTime(), targetMs - clock.consumedMs));
  }
  return {
    state: clock.state,
    targetMinutes,
    consumedMs,
    remainingMs: targetMs - consumedMs,
    dueAt,
    breached: consumedMs > targetMs || (dueAt !== null && at.getTime() > dueAt.getTime()),
  };
}
