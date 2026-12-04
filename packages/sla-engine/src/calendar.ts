import { isValidTimeZone } from "./time-zone";

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type Weekday = (typeof WEEKDAYS)[number];

/** Opening hours on one local day, `HH:MM` wall-clock time; `end` may be `24:00`. */
export interface BusinessWindow {
  start: string;
  end: string;
}

/**
 * A workspace's business calendar. Hours are local wall-clock times in
 * `timeZone`, so a 09:00–18:00 day stays 09:00–18:00 across DST changes.
 */
export interface BusinessCalendar {
  /** IANA name, e.g. `Europe/Madrid`. */
  timeZone: string;
  /** Windows per weekday; a missing or empty day is closed. */
  weekly: Partial<Record<Weekday, readonly BusinessWindow[]>>;
  /** Local dates (`YYYY-MM-DD`) with no business hours at all. */
  holidays: readonly string[];
}

export const MAX_WINDOWS_PER_DAY = 6;
export const MAX_HOLIDAYS = 500;
/**
 * Fewest business minutes a week must have. Together with the largest policy
 * target (`MAX_TARGET_MINUTES`) and `MAX_HOLIDAYS` it keeps every due time
 * within `SEARCH_HORIZON_DAYS`.
 */
export const MIN_WEEKLY_MINUTES = 120;

export interface CalendarIssue {
  /** Dotted path into the calendar, e.g. `weekly.mon.1.end` or `holidays.3`. */
  path: string;
  code:
    | "invalid_time_zone"
    | "invalid_time"
    | "empty_window"
    | "overlapping_windows"
    | "too_many_windows"
    | "unknown_weekday"
    | "invalid_date"
    | "duplicate_holiday"
    | "too_many_holidays"
    | "too_few_business_minutes";
  message: string;
}

const TIME = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Minute of the day for `HH:MM`, or 1440 for `24:00` when `allowEndOfDay`; null when malformed. */
export function parseWallTime(value: string, allowEndOfDay: boolean): number | null {
  if (allowEndOfDay && value === "24:00") return 1440;
  const m = TIME.exec(value);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

export function isValidLocalDate(value: string): boolean {
  const m = DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1970 && date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** Every problem with a calendar, in a stable order (time zone, weekdays Mon→Sun, holidays, totals). Empty = valid. */
export function calendarIssues(calendar: BusinessCalendar): CalendarIssue[] {
  const issues: CalendarIssue[] = [];
  if (!isValidTimeZone(calendar.timeZone)) {
    issues.push({ path: "timeZone", code: "invalid_time_zone", message: "Use an IANA time zone such as Europe/Madrid" });
  }

  for (const key of Object.keys(calendar.weekly)) {
    if (!(WEEKDAYS as readonly string[]).includes(key)) {
      issues.push({ path: `weekly.${key}`, code: "unknown_weekday", message: "Weekdays are mon, tue, wed, thu, fri, sat and sun" });
    }
  }

  let weeklyMinutes = 0;
  for (const day of WEEKDAYS) {
    const windows = calendar.weekly[day] ?? [];
    if (windows.length > MAX_WINDOWS_PER_DAY) {
      issues.push({ path: `weekly.${day}`, code: "too_many_windows", message: `At most ${MAX_WINDOWS_PER_DAY} windows per day` });
    }
    const parsed: { start: number; end: number; index: number }[] = [];
    windows.forEach((window, index) => {
      const start = parseWallTime(window.start, false);
      const end = parseWallTime(window.end, true);
      if (start === null) {
        issues.push({ path: `weekly.${day}.${index}.start`, code: "invalid_time", message: "Use HH:MM between 00:00 and 23:59" });
      }
      if (end === null) {
        issues.push({ path: `weekly.${day}.${index}.end`, code: "invalid_time", message: "Use HH:MM between 00:01 and 24:00" });
      }
      if (start === null || end === null) return;
      if (end <= start) {
        issues.push({ path: `weekly.${day}.${index}`, code: "empty_window", message: "A window must end after it starts" });
        return;
      }
      parsed.push({ start, end, index });
    });
    parsed.sort((a, b) => a.start - b.start || a.index - b.index);
    for (let i = 1; i < parsed.length; i++) {
      if (parsed[i]!.start < parsed[i - 1]!.end) {
        issues.push({
          path: `weekly.${day}.${parsed[i]!.index}`,
          code: "overlapping_windows",
          message: "Windows on the same day must not overlap",
        });
      }
    }
    // Overlaps are reported above; count each minute once for the weekly total.
    let coveredUntil = 0;
    for (const w of parsed) {
      weeklyMinutes += Math.max(0, w.end - Math.max(w.start, coveredUntil));
      coveredUntil = Math.max(coveredUntil, w.end);
    }
  }

  if (calendar.holidays.length > MAX_HOLIDAYS) {
    issues.push({ path: "holidays", code: "too_many_holidays", message: `At most ${MAX_HOLIDAYS} holidays` });
  }
  const seen = new Set<string>();
  calendar.holidays.forEach((holiday, index) => {
    if (!isValidLocalDate(holiday)) {
      issues.push({ path: `holidays.${index}`, code: "invalid_date", message: "Use a real date as YYYY-MM-DD" });
    } else if (seen.has(holiday)) {
      issues.push({ path: `holidays.${index}`, code: "duplicate_holiday", message: "This date is already a holiday" });
    }
    seen.add(holiday);
  });

  if (weeklyMinutes < MIN_WEEKLY_MINUTES) {
    issues.push({
      path: "weekly",
      code: "too_few_business_minutes",
      message: `The week needs at least ${MIN_WEEKLY_MINUTES} business minutes`,
    });
  }
  return issues;
}

export class InvalidCalendarError extends Error {
  constructor(readonly issues: CalendarIssue[]) {
    super(`invalid business calendar: ${issues.map((i) => `${i.path} ${i.code}`).join(", ")}`);
    this.name = "InvalidCalendarError";
  }
}

/** A validated calendar in the shape the clock works with. */
export interface CompiledCalendar {
  readonly timeZone: string;
  /** Index 0 = Sunday … 6 = Saturday (like `Date#getUTCDay`); minute-of-day pairs, sorted. */
  readonly windowsByDay: readonly (readonly (readonly [number, number])[])[];
  readonly holidays: ReadonlySet<string>;
}

/** Validates and parses a calendar; throws `InvalidCalendarError` listing every issue. */
export function compileCalendar(calendar: BusinessCalendar): CompiledCalendar {
  const issues = calendarIssues(calendar);
  if (issues.length > 0) throw new InvalidCalendarError(issues);
  const order: Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  return {
    timeZone: calendar.timeZone,
    windowsByDay: order.map((day) =>
      (calendar.weekly[day] ?? [])
        .map((w) => [parseWallTime(w.start, false)!, parseWallTime(w.end, true)!] as const)
        .sort((a, b) => a[0] - b[0]),
    ),
    holidays: new Set(calendar.holidays),
  };
}
