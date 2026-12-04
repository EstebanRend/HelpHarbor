import { describe, expect, it } from "vitest";
import {
  addBusinessMs,
  type BusinessCalendar,
  businessMsBetween,
  isBusinessTime,
  MAX_TARGET_MINUTES,
  SEARCH_HORIZON_DAYS,
  SlaHorizonError,
} from "./index";

const MINUTE = 60_000;
const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

const madrid: BusinessCalendar = {
  timeZone: "Europe/Madrid",
  weekly: {
    mon: [{ start: "09:00", end: "13:30" }, { start: "15:00", end: "18:00" }],
    tue: [{ start: "09:00", end: "18:00" }],
    wed: [{ start: "09:00", end: "18:00" }],
    thu: [{ start: "09:00", end: "18:00" }],
    fri: [{ start: "08:00", end: "15:00" }],
    sun: [{ start: "01:30", end: "03:30" }],
  },
  holidays: ["2026-03-31", "2026-10-26"],
};

/**
 * Oracle that knows nothing about window instants: it asks `Intl` for the
 * wall clock of every minute and checks it against the weekly table. It is
 * only exact for minute-aligned inputs, which is all it is used with.
 */
const oracleFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: madrid.timeZone,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "numeric",
  minute: "numeric",
  weekday: "short",
});

function wallClockIsOpen(cal: BusinessCalendar, instant: number): boolean {
  const parts = Object.fromEntries(oracleFormat.formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  if (cal.holidays.includes(date)) return false;
  const weekday = DAYS.find((d) => d === String(parts.weekday).toLowerCase().slice(0, 3))!;
  const minute = Number(parts.hour) * 60 + Number(parts.minute);
  return (cal.weekly[weekday] ?? []).some((w) => {
    const [sh, sm] = w.start.split(":").map(Number);
    const [eh, em] = w.end.split(":").map(Number);
    return minute >= sh! * 60 + sm! && minute < eh! * 60 + em!;
  });
}

// Small deterministic generator so failures reproduce.
function lcg(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("business time against a minute-by-minute oracle", () => {
  // Weeks around both 2026 clock changes in Madrid plus an ordinary week.
  const weeks = [Date.parse("2026-03-25T00:00:00Z"), Date.parse("2026-10-21T00:00:00Z"), Date.parse("2026-06-10T00:00:00Z")];
  const random = lcg(20261204);

  it("counts the same business minutes for random spans", () => {
    for (let i = 0; i < 60; i++) {
      const base = weeks[i % weeks.length]!;
      const from = base + Math.floor(random() * 7 * 1440) * MINUTE;
      const to = from + Math.floor(random() * 3 * 1440) * MINUTE;
      let expected = 0;
      for (let t = from; t < to; t += MINUTE) if (wallClockIsOpen(madrid, t)) expected += MINUTE;
      expect(businessMsBetween(madrid, from, to), new Date(from).toISOString()).toBe(expected);
    }
  });

  it("finds the minute at which the target is reached", () => {
    for (let i = 0; i < 60; i++) {
      const base = weeks[i % weeks.length]!;
      const start = base + Math.floor(random() * 7 * 1440) * MINUTE;
      const minutes = 1 + Math.floor(random() * 900);
      let t = start;
      let left = minutes;
      for (; left > 0; t += MINUTE) if (wallClockIsOpen(madrid, t)) left--;
      // `t` is one minute past the last business minute used.
      expect(addBusinessMs(madrid, start, minutes * MINUTE), new Date(start).toISOString()).toBe(t);
      expect(businessMsBetween(madrid, start, t)).toBe(minutes * MINUTE);
    }
  });

  it("agrees on whether an instant is business time", () => {
    for (let i = 0; i < 300; i++) {
      const t = weeks[i % weeks.length]! + Math.floor(random() * 7 * 1440) * MINUTE;
      expect(isBusinessTime(madrid, new Date(t)), new Date(t).toISOString()).toBe(wallClockIsOpen(madrid, t));
    }
  });
});

describe("business time edge cases", () => {
  it("adds across a whole year of holidays (every Monday of 2027)", () => {
    const holidays: string[] = [];
    for (let d = Date.parse("2027-01-01T00:00:00Z"); d < Date.parse("2027-12-31T00:00:00Z"); d += 86_400_000) {
      holidays.push(new Date(d).toISOString().slice(0, 10));
    }
    const cal: BusinessCalendar = { timeZone: "UTC", weekly: { mon: [{ start: "09:00", end: "17:00" }] }, holidays };
    expect(new Date(addBusinessMs(cal, Date.parse("2026-12-31T12:00:00Z"), MINUTE)).toISOString()).toBe(
      "2028-01-03T09:01:00.000Z",
    );
  });

  it("reaches the largest target on the slowest calendar within the search horizon", () => {
    const slow: BusinessCalendar = { timeZone: "UTC", weekly: { wed: [{ start: "10:00", end: "12:00" }] }, holidays: [] };
    const due = addBusinessMs(slow, Date.parse("2026-01-01T00:00:00Z"), MAX_TARGET_MINUTES * MINUTE);
    expect(due - Date.parse("2026-01-01T00:00:00Z")).toBeLessThan(SEARCH_HORIZON_DAYS * 86_400_000);
  });

  it("rejects bad input", () => {
    expect(() => addBusinessMs(madrid, Number.NaN, MINUTE)).toThrow(RangeError);
    expect(() => addBusinessMs(madrid, 0, -1)).toThrow(RangeError);
    expect(() => businessMsBetween(madrid, 10, 5)).toThrow(RangeError);
    expect(() => addBusinessMs({ ...madrid, timeZone: "Mars/Olympus" }, 0, MINUTE)).toThrow(/invalid business calendar/);
  });

  it("gives up with SlaHorizonError instead of looping forever", () => {
    const cal: BusinessCalendar = { timeZone: "UTC", weekly: { mon: [{ start: "00:00", end: "24:00" }] }, holidays: [] };
    expect(() => addBusinessMs(cal, 0, (SEARCH_HORIZON_DAYS / 7 + 10) * 1440 * MINUTE)).toThrow(SlaHorizonError);
  });
});
