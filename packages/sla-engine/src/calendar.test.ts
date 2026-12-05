import { describe, expect, it } from "vitest";
import { type BusinessCalendar, calendarIssues, compileCalendar, InvalidCalendarError, isValidTimeZone } from "./index";

const weekdays: BusinessCalendar = {
  timeZone: "Europe/Madrid",
  weekly: { mon: [{ start: "09:00", end: "18:00" }], fri: [{ start: "09:00", end: "14:00" }] },
  holidays: ["2026-12-25"],
};

describe("calendarIssues", () => {
  it("accepts a valid calendar", () => {
    expect(calendarIssues(weekdays)).toEqual([]);
    expect(compileCalendar(weekdays).windowsByDay[1]).toEqual([[540, 1080]]);
  });

  it("lists every problem with its path, in a stable order", () => {
    const issues = calendarIssues({
      timeZone: "+01:00",
      weekly: {
        mon: [{ start: "9:00", end: "18:00" }],
        tue: [{ start: "10:00", end: "10:00" }],
        wed: [{ start: "09:00", end: "13:00" }, { start: "12:00", end: "18:00" }],
        thu: [{ start: "00:00", end: "24:00" }],
        fri: [{ start: "24:00", end: "24:00" }],
      },
      holidays: ["2026-02-30", "2026-12-25", "2026-12-25"],
    });
    expect(issues.map((i) => `${i.path} ${i.code}`)).toEqual([
      "timeZone invalid_time_zone",
      "weekly.mon.0.start invalid_time",
      "weekly.tue.0 empty_window",
      "weekly.wed.1 overlapping_windows",
      "weekly.fri.0.start invalid_time",
      "holidays.0 invalid_date",
      "holidays.2 duplicate_holiday",
    ]);
  });

  it("refuses unknown weekdays, too many windows and too few business minutes", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ start: `0${i}:00`, end: `0${i}:01` }));
    const issues = calendarIssues({
      timeZone: "UTC",
      weekly: { mon: many, someday: [] } as BusinessCalendar["weekly"],
      holidays: [],
    });
    expect(issues.map((i) => i.code)).toEqual(["unknown_weekday", "too_many_windows", "too_few_business_minutes"]);
  });

  it("allows touching windows and 24:00 as an end", () => {
    expect(
      calendarIssues({
        timeZone: "Asia/Kolkata",
        weekly: { sat: [{ start: "00:00", end: "12:00" }, { start: "12:00", end: "24:00" }] },
        holidays: [],
      }),
    ).toEqual([]);
  });

  it("compileCalendar throws every issue at once", () => {
    try {
      compileCalendar({ ...weekdays, holidays: ["tomorrow"] });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidCalendarError);
      expect((error as InvalidCalendarError).issues).toEqual([
        { path: "holidays.0", code: "invalid_date", message: "Use a real date as YYYY-MM-DD" },
      ]);
    }
  });
});

describe("isValidTimeZone", () => {
  it.each(["Europe/Madrid", "America/Argentina/Buenos_Aires", "UTC", "Etc/GMT+5"])("accepts %s", (tz) => {
    expect(isValidTimeZone(tz)).toBe(true);
  });
  it.each(["", "+01:00", "Europe/Atlantis", "europe madrid", "CET-1"])("refuses %s", (tz) => {
    expect(isValidTimeZone(tz)).toBe(false);
  });
});
