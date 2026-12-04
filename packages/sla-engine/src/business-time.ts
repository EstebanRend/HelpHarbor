import { type BusinessCalendar, type CompiledCalendar, compileCalendar } from "./calendar";
import {
  epochDay,
  formatLocalDate,
  fromEpochDay,
  instantOfWallTime,
  localDateOf,
  MINUTE_MS,
  weekdayOf,
} from "./time-zone";

/** Largest SLA target a policy may set: 90 days' worth of minutes. */
export const MAX_TARGET_MINUTES = 129_600;
/**
 * How far ahead a due time is searched. The slowest valid calendar
 * (`MIN_WEEKLY_MINUTES` a week, every holiday closing a whole week) reaches
 * `MAX_TARGET_MINUTES` in about 30 years.
 */
export const SEARCH_HORIZON_DAYS = 11_500;

export type CalendarInput = BusinessCalendar | CompiledCalendar;

function compiled(calendar: CalendarInput): CompiledCalendar {
  return "windowsByDay" in calendar ? calendar : compileCalendar(calendar);
}

export class SlaHorizonError extends Error {
  constructor() {
    super(`no due time within ${SEARCH_HORIZON_DAYS} days`);
    this.name = "SlaHorizonError";
  }
}

/** Business windows of one local date as `[start, end)` instants in ms; empty on holidays and closed days. */
export function windowsOnDay(calendar: CompiledCalendar, day: number): [number, number][] {
  const date = fromEpochDay(day);
  if (calendar.holidays.has(formatLocalDate(date))) return [];
  const result: [number, number][] = [];
  for (const [startMin, endMin] of calendar.windowsByDay[weekdayOf(date)]!) {
    const start = instantOfWallTime(calendar.timeZone, date, startMin);
    const end = instantOfWallTime(calendar.timeZone, date, endMin);
    // A window that falls wholly inside a skipped hour has no business time.
    if (end > start) result.push([start, end]);
  }
  return result;
}

function assertInstant(value: number, name: string): void {
  if (!Number.isFinite(value)) throw new RangeError(`${name} must be a valid instant`);
}

/**
 * The instant at which `ms` business milliseconds have elapsed from `start`.
 * Elapsed time inside a window is real time, so a window that spans a clock
 * change is one hour shorter or longer that day. Reaching the target exactly at
 * a window's end returns that end, not the next opening.
 */
export function addBusinessMs(calendar: CalendarInput, start: number, ms: number): number {
  assertInstant(start, "start");
  if (!Number.isFinite(ms) || ms < 0) throw new RangeError("business time to add must be a non-negative number");
  if (ms === 0) return start;
  const cal = compiled(calendar);
  let remaining = ms;
  // Start a day early: around a clock change at midnight an instant can still sit in the previous local day's window.
  const first = epochDay(localDateOf(cal.timeZone, start)) - 1;
  for (let day = first; day <= first + SEARCH_HORIZON_DAYS; day++) {
    for (const [windowStart, windowEnd] of windowsOnDay(cal, day)) {
      const from = Math.max(windowStart, start);
      if (from >= windowEnd) continue;
      const available = windowEnd - from;
      if (remaining <= available) return from + remaining;
      remaining -= available;
    }
  }
  throw new SlaHorizonError();
}

/** Business milliseconds in `[from, to)`. Throws when `to` is before `from`. */
export function businessMsBetween(calendar: CalendarInput, from: number, to: number): number {
  assertInstant(from, "from");
  assertInstant(to, "to");
  if (to < from) throw new RangeError("`to` must not be before `from`");
  if (to === from) return 0;
  const cal = compiled(calendar);
  let total = 0;
  const last = epochDay(localDateOf(cal.timeZone, to));
  for (let day = epochDay(localDateOf(cal.timeZone, from)) - 1; day <= last; day++) {
    for (const [windowStart, windowEnd] of windowsOnDay(cal, day)) {
      const overlap = Math.min(windowEnd, to) - Math.max(windowStart, from);
      if (overlap > 0) total += overlap;
    }
  }
  return total;
}

/** `start` plus a number of business minutes (fractions allowed). */
export function addBusinessMinutes(calendar: CalendarInput, start: Date, minutes: number): Date {
  return new Date(addBusinessMs(calendar, start.getTime(), minutes * MINUTE_MS));
}

/** Whole business minutes in `[from, to)`, rounded down. */
export function businessMinutesBetween(calendar: CalendarInput, from: Date, to: Date): number {
  return Math.floor(businessMsBetween(calendar, from.getTime(), to.getTime()) / MINUTE_MS);
}

/** True when `at` lies inside a business window. */
export function isBusinessTime(calendar: CalendarInput, at: Date): boolean {
  const cal = compiled(calendar);
  const t = at.getTime();
  const day = epochDay(localDateOf(cal.timeZone, t));
  return [day - 1, day].some((d) => windowsOnDay(cal, d).some(([s, e]) => t >= s && t < e));
}
