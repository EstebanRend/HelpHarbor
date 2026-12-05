import type { SlaPolicy, SlaTarget, TicketSla } from "@helpharbor/contracts";
import { describe, expect, it } from "vitest";
import {
  checkDraft,
  draftOf,
  formatDuration,
  formatZoned,
  localWallTime,
  parseHolidaysText,
  parseWindowsText,
  previewDueTimes,
  saveCalendar,
  queueSlaBadge,
  slaTargetView,
  windowsToText,
} from "./sla";

const MIN = 60_000;
const NOW = new Date("2026-12-07T10:00:00Z");

const target = (overrides: Partial<SlaTarget>): SlaTarget => ({
  targetMins: 60,
  state: "running",
  consumedMs: 0,
  since: "2026-12-07T09:30:00.000Z",
  dueAt: "2026-12-07T10:30:00.000Z",
  ...overrides,
});

describe("formatDuration", () => {
  it("rounds to minutes and switches to hours and days", () => {
    expect(formatDuration(44.6 * MIN)).toBe("45 min");
    expect(formatDuration(60 * MIN)).toBe("1 h");
    expect(formatDuration(125 * MIN)).toBe("2 h 5 min");
    expect(formatDuration(52 * 60 * MIN)).toBe("2 d 4 h");
    expect(formatDuration(52 * 60 * MIN, { days: false })).toBe("52 h");
    expect(formatDuration(-5)).toBe("0 min");
  });
});

describe("slaTargetView", () => {
  it("running: due in, soon within an hour or a quarter of the target, overdue after", () => {
    expect(slaTargetView(target({ targetMins: 480, dueAt: "2026-12-07T14:00:00.000Z" }), NOW)).toEqual({ tone: "ok", label: "Due in 4 h" });
    expect(slaTargetView(target({}), NOW)).toEqual({ tone: "soon", label: "Due in 30 min" });
    expect(slaTargetView(target({ targetMins: 2880, dueAt: "2026-12-07T21:00:00.000Z" }), NOW).tone).toBe("soon");
    expect(slaTargetView(target({ dueAt: "2026-12-07T08:55:00.000Z" }), NOW)).toEqual({ tone: "breached", label: "Overdue by 1 h 5 min" });
    expect(slaTargetView(target({ dueAt: null, consumedMs: 70 * MIN }), NOW)).toEqual({ tone: "breached", label: "Overdue" });
  });

  it("paused shows the business time left; stopped shows met or missed", () => {
    expect(slaTargetView(target({ state: "paused", consumedMs: 25 * MIN, dueAt: null }), NOW)).toEqual({
      tone: "paused",
      label: "Paused · 35 min left",
    });
    expect(slaTargetView(target({ state: "paused", consumedMs: 61 * MIN, dueAt: null }), NOW).tone).toBe("missed");
    expect(slaTargetView(target({ state: "stopped", consumedMs: 60 * MIN, dueAt: null }), NOW)).toEqual({ tone: "met", label: "Met" });
    expect(slaTargetView(target({ state: "stopped", consumedMs: 75 * MIN, dueAt: null }), NOW)).toEqual({
      tone: "missed",
      label: "Missed by 15 min",
    });
  });
});

describe("queueSlaBadge", () => {
  const sla = (first: Partial<SlaTarget>, resolution: Partial<SlaTarget>) =>
    ({ firstResponse: target(first), resolution: target({ targetMins: 480, dueAt: "2026-12-07T17:30:00.000Z", ...resolution }) }) as TicketSla;

  it("shows first response until it stops, then resolution, then only a miss", () => {
    expect(queueSlaBadge(null, NOW)).toBeNull();
    expect(queueSlaBadge(sla({}, {}), NOW)).toMatchObject({ target: "firstResponse", tone: "soon" });
    expect(queueSlaBadge(sla({ state: "stopped", consumedMs: 10 * MIN }, {}), NOW)).toMatchObject({ target: "resolution", tone: "ok" });
    const done = { state: "stopped" as const, dueAt: null };
    expect(queueSlaBadge(sla({ ...done, consumedMs: 10 * MIN }, { ...done, consumedMs: 100 * MIN }), NOW)).toBeNull();
    expect(queueSlaBadge(sla({ ...done, consumedMs: 90 * MIN }, { ...done, consumedMs: 100 * MIN }), NOW)).toMatchObject({
      target: "firstResponse",
      tone: "missed",
    });
  });
});

describe("calendar editor", () => {
  it("reads windows with hyphens or dashes and pads hours", () => {
    expect(parseWindowsText("9:00-12:00, 13:00–18:00")).toEqual({
      windows: [{ start: "09:00", end: "12:00" }, { start: "13:00", end: "18:00" }],
    });
    expect(parseWindowsText("  ")).toEqual({ windows: [] });
    expect(parseWindowsText("9 to 5")).toEqual({ error: "“9 to 5” is not a window like 09:00–17:00" });
    expect(windowsToText([{ start: "08:00", end: "24:00" }])).toBe("08:00–24:00");
  });

  it("reads holidays from lines or commas, sorted without duplicates", () => {
    expect(parseHolidaysText("2026-12-25\n2026-12-08, 2026-12-25 ")).toEqual(["2026-12-08", "2026-12-25"]);
  });

  it("round-trips a saved calendar and reports problems by field with the engine's rules", () => {
    const draft = draftOf({
      timeZone: "Europe/Madrid",
      weekly: { mon: [{ start: "09:00", end: "18:00" }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
      holidays: ["2026-12-25"],
    });
    expect(draft.days.mon).toBe("09:00–18:00");
    expect(checkDraft(draft)).toMatchObject({ problems: {} });

    const broken = checkDraft({
      ...draft,
      timeZone: "Mars/Olympus",
      days: { ...draft.days, tue: "10:00-12:00, 11:00-13:00", wed: "18:00-09:00" },
      holidays: "2026-02-30",
    });
    expect(Object.keys(broken.problems).sort()).toEqual(["holidays", "timeZone", "tue", "wed"]);
    expect(broken.problems.holidays![0]).toMatch(/^2026-02-30: /);
    expect(broken.problems.wed![0]).toMatch(/^Window 1: /);

    const unreadable = checkDraft({ ...draft, days: { ...draft.days, fri: "all day" } });
    expect(unreadable.calendar).toBeNull();
    expect(unreadable.problems.fri).toHaveLength(1);
  });
});

describe("localWallTime", () => {
  it("gives the zone's wall time in datetime-local format, across the date line", () => {
    expect(localWallTime(new Date("2026-12-07T23:30:00Z"), "Europe/Madrid")).toBe("2026-12-08T00:30");
    expect(localWallTime(new Date("2026-12-07T23:30:00Z"), "America/Bogota")).toBe("2026-12-07T18:30");
    expect(localWallTime(new Date("2026-12-07T23:30:00Z"), "Nowhere/City")).toBe("");
  });
});

describe("previewDueTimes", () => {
  const policies: SlaPolicy[] = [
    { priority: "urgent", version: 1, firstResponseMins: 60, resolutionMins: 480, createdAt: "2026-11-30T09:00:00.000Z" },
  ];
  const calendar = {
    timeZone: "Europe/Madrid",
    weekly: {
      mon: [{ start: "09:00", end: "18:00" }],
      tue: [{ start: "09:00", end: "18:00" }],
      wed: [{ start: "09:00", end: "18:00" }],
      thu: [{ start: "09:00", end: "18:00" }],
      fri: [{ start: "09:00", end: "18:00" }],
      sat: [],
      sun: [],
    },
    holidays: ["2027-03-29"],
  };

  it("reads the received time in the calendar's zone and carries targets across the DST weekend and a holiday", () => {
    const preview = previewDueTimes(calendar, "2027-03-26T17:30", policies);
    if ("error" in preview) throw new Error(preview.error);
    expect(preview.receivedAt.toISOString()).toBe("2027-03-26T16:30:00.000Z");
    // 30 min on Friday; Monday 29 is a holiday; 30 more on Tuesday from 09:00 CEST.
    expect(preview.rows[0]!.firstResponseDue.toISOString()).toBe("2027-03-30T07:30:00.000Z");
    expect(formatZoned(preview.rows[0]!.firstResponseDue, "Europe/Madrid")).toContain("09:30");
    // 480 = 30 Friday + 450 Tuesday → Tuesday 16:30 CEST.
    expect(preview.rows[0]!.resolutionDue.toISOString()).toBe("2027-03-30T14:30:00.000Z");
  });

  it("asks for a time or a valid zone instead of guessing", () => {
    expect(previewDueTimes(calendar, "", policies)).toEqual({ error: "Pick the date and time the ticket arrives." });
    expect(previewDueTimes({ ...calendar, timeZone: "Nowhere/City" }, "2027-03-26T17:30", policies)).toEqual({
      error: "Fix the time zone to see due times.",
    });
  });
});

describe("saveCalendar", () => {
  const body = { timeZone: "Europe/Madrid", weekly: draftOfWeekly(), holidays: [] };
  function draftOfWeekly() {
    return { mon: [{ start: "09:00", end: "17:00" }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };
  }
  const saved = { version: 3, ...body, createdAt: "2026-12-04T10:00:00.000Z" };
  const reply = (status: number, json: unknown) =>
    (async () => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

  it("sends If-Match and the CSRF token, and reads 201 / 200", async () => {
    let seen: RequestInit | undefined;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ calendar: saved }), { status: 201 });
    }) as unknown as typeof fetch;
    expect(await saveCalendar(2, body, "csrf-1", fetchImpl)).toEqual({ state: "saved", calendar: saved, created: true });
    expect(seen?.method).toBe("PUT");
    expect(seen?.headers).toMatchObject({ "if-match": '"sla-calendar.2"', "x-csrf-token": "csrf-1" });
    expect(await saveCalendar(3, body, "csrf-1", reply(200, { calendar: saved }))).toMatchObject({ created: false });
  });

  it("maps conflicts, refusals and sign-out", async () => {
    const conflict = { error: { code: "version_conflict", message: "Someone saved" }, latest: { calendar: saved } };
    expect(await saveCalendar(2, body, "c", reply(409, conflict))).toEqual({ state: "conflict", latest: saved });
    const invalid = { error: { code: "invalid_calendar", message: "x", details: [{ path: "timeZone", message: "Use an IANA time zone" }] } };
    expect(await saveCalendar(2, body, "c", reply(422, invalid))).toEqual({ state: "invalid", messages: ["timeZone: Use an IANA time zone"] });
    expect(await saveCalendar(2, body, "c", reply(401, {}))).toEqual({ state: "unauthenticated" });
    expect(await saveCalendar(2, body, "c", reply(403, { error: { code: "forbidden", message: "no" } }))).toEqual({
      state: "failed",
      status: 403,
      code: "forbidden",
    });
  });
});
