/**
 * Wall-clock ↔ instant conversion for one IANA time zone, using only `Intl`
 * (the tz database that ships with the runtime). No I/O, no global state
 * beyond a cache of formatters.
 */

export const MINUTE_MS = 60_000;
export const DAY_MS = 86_400_000;

/** A calendar date in a time zone, e.g. `{ year: 2026, month: 11, day: 20 }`. */
export interface LocalDate {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

const IANA_NAME = /^(?:UTC|[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/;

/** True for names the runtime's tz database knows, such as `Europe/Madrid` or `UTC`. Offsets like `+01:00` are refused. */
export function isValidTimeZone(timeZone: string): boolean {
  if (!IANA_NAME.test(timeZone)) return false;
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallClock extends LocalDate {
  hour: number;
  minute: number;
  second: number;
}

function wallClock(timeZone: string, instant: number): WallClock {
  const values: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  return {
    year: values.year!,
    month: values.month!,
    day: values.day!,
    hour: values.hour!,
    minute: values.minute!,
    second: values.second!,
  };
}

/** UTC offset (local − UTC) in milliseconds at an instant. Whole seconds only, like every offset in use today. */
export function offsetAt(timeZone: string, instant: number): number {
  const w = wallClock(timeZone, instant);
  const wallAsUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
  return wallAsUtc - Math.floor(instant / 1000) * 1000;
}

/** The local calendar date of an instant. */
export function localDateOf(timeZone: string, instant: number): LocalDate {
  const { year, month, day } = wallClock(timeZone, instant);
  return { year, month, day };
}

/** Days since 1970-01-01 of a local date, ignoring time zones; handy for iterating and comparing dates. */
export function epochDay(date: LocalDate): number {
  return Date.UTC(date.year, date.month - 1, date.day) / DAY_MS;
}

export function fromEpochDay(day: number): LocalDate {
  const d = new Date(day * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** 0 = Sunday … 6 = Saturday. */
export function weekdayOf(date: LocalDate): number {
  return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
}

export function formatLocalDate(date: LocalDate): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(date.year, 4)}-${pad(date.month)}-${pad(date.day)}`;
}

/**
 * The instant at which the local wall clock shows `minuteOfDay` (0–1440;
 * 1440 is the next day's midnight) on `date`.
 *
 * - Repeated wall time (clocks go back): the **first** occurrence.
 * - Skipped wall time (clocks go forward): the time is read with the offset
 *   in force before the change, which lands just as far after the gap,
 *   e.g. 02:30 on a day Madrid jumps from 02:00 to 03:00 → 03:30.
 *
 * Assumes at most one offset change within a day either side, which holds for
 * every zone in the tz database.
 */
export function instantOfWallTime(timeZone: string, date: LocalDate, minuteOfDay: number): number {
  const naive = Date.UTC(date.year, date.month - 1, date.day) + minuteOfDay * MINUTE_MS;
  const before = offsetAt(timeZone, naive - DAY_MS);
  const after = offsetAt(timeZone, naive + DAY_MS);
  const early = naive - before;
  const late = naive - after;
  const earlyValid = offsetAt(timeZone, early) === before;
  const lateValid = offsetAt(timeZone, late) === after;
  if (earlyValid && lateValid) return Math.min(early, late);
  if (earlyValid) return early;
  if (lateValid) return late;
  return early;
}
