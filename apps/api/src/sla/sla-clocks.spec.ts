import { ObjectId } from "mongodb";
import type { CalendarInput } from "@helpharbor/sla-engine";
import type { SlaCalendarDoc, SlaPolicyDoc, TicketSlaDoc } from "../database/documents";
import { advanceSla, checkSla, nextCheckAt, retargetSla, slaTargetsOf } from "./sla-clocks";
import { ticketSlaTerms, toTicketSla } from "./sla-terms";

const MIN = 60_000;
const at = (iso: string) => new Date(iso);

/** Madrid, Mon–Fri 09:00–17:00, Tuesday 8 December 2026 is a holiday. Winter = UTC+1, summer = UTC+2. */
const CALENDAR_DOC: SlaCalendarDoc = {
  _id: new ObjectId(),
  tenantId: new ObjectId(),
  version: 3,
  timeZone: "Europe/Madrid",
  weekly: {
    mon: [{ start: "09:00", end: "17:00" }],
    tue: [{ start: "09:00", end: "17:00" }],
    wed: [{ start: "09:00", end: "17:00" }],
    thu: [{ start: "09:00", end: "17:00" }],
    fri: [{ start: "09:00", end: "17:00" }],
    sat: [],
    sun: [],
  },
  holidays: ["2026-12-08"],
  createdBy: null,
  createdAt: at("2026-11-01T00:00:00Z"),
};
const CALENDAR: CalendarInput = { timeZone: CALENDAR_DOC.timeZone, weekly: CALENDAR_DOC.weekly, holidays: CALENDAR_DOC.holidays };

const policy = (priority: SlaPolicyDoc["priority"], version: number, firstResponseMins: number, resolutionMins: number): SlaPolicyDoc => ({
  _id: new ObjectId(),
  tenantId: CALENDAR_DOC.tenantId,
  priority,
  version,
  firstResponseMins,
  resolutionMins,
  createdBy: null,
  createdAt: at("2026-11-01T00:00:00Z"),
});

const NORMAL = policy("normal", 2, 60, 480);

function received(iso: string, p = NORMAL): TicketSlaDoc {
  return ticketSlaTerms(CALENDAR_DOC, p, at(iso));
}

describe("SLA clocks on ticket changes", () => {
  it("starts both targets running when the ticket is received; the first check is the first-response due time", () => {
    // Monday 7 December 09:00 Madrid.
    const sla = received("2026-12-07T08:00:00Z");
    const targets = slaTargetsOf(sla);
    expect(targets.firstResponse).toMatchObject({ targetMins: 60, clock: { state: "running", consumedMs: 0 }, breachedAt: null });
    expect(targets.firstResponse.dueAt).toEqual(at("2026-12-07T09:00:00Z"));
    // 480 business minutes = the whole Monday.
    expect(targets.resolution.dueAt).toEqual(at("2026-12-07T16:00:00Z"));
    expect(nextCheckAt(targets)).toEqual(at("2026-12-07T09:00:00Z"));
  });

  it("pauses while waiting on the customer and resumes after the holiday with the time already used", () => {
    const sla = received("2026-12-07T08:00:00Z");
    // 09:30 Madrid → pending_customer: 30 minutes used.
    const paused = advanceSla(CALENDAR, sla, [{ kind: "status", from: "open", to: "pending_customer" }], at("2026-12-07T08:30:00Z"));
    expect(paused.sla.firstResponse).toMatchObject({ clock: { state: "paused", consumedMs: 30 * MIN }, dueAt: null });
    expect(paused.nextCheckAt).toBeNull();
    expect(paused.breaches).toEqual([]);

    // Customer answers Wednesday 10:00 (Tuesday is a holiday): 30 + 450 minutes left.
    const resumed = advanceSla(CALENDAR, paused.sla, [{ kind: "status", from: "pending_customer", to: "open" }], at("2026-12-09T09:00:00Z"));
    expect(resumed.sla.firstResponse!.dueAt).toEqual(at("2026-12-09T09:30:00Z"));
    // 420 minutes to Wednesday 17:00, the last 30 on Thursday 09:30.
    expect(resumed.sla.resolution!.dueAt).toEqual(at("2026-12-10T08:30:00Z"));
    expect(resumed.nextCheckAt).toEqual(at("2026-12-09T09:30:00Z"));
  });

  it("skips the holiday at the edge of the day: 16:30 Monday + 60 min is Wednesday 09:30", () => {
    const sla = received("2026-12-07T15:30:00Z");
    expect(slaTargetsOf(sla).firstResponse.dueAt).toEqual(at("2026-12-09T08:30:00Z"));
  });

  it("counts the DST week on wall-clock hours: Friday 16:00 + 120 min is Monday 10:00 summer time", () => {
    // Friday 26 March 2027 16:00 CET (UTC+1); clocks go forward on Sunday the 28th.
    const sla = received("2027-03-26T15:00:00Z", policy("high", 1, 120, 600));
    // 60 minutes on Friday, 60 on Monday from 09:00 CEST (UTC+2) → 10:00 CEST.
    expect(slaTargetsOf(sla).firstResponse.dueAt).toEqual(at("2027-03-29T08:00:00Z"));
    // Autumn: Friday 23 October 2026 16:00 CEST + 120 → Monday 26th 10:00 CET (UTC+1).
    const autumn = received("2026-10-23T14:00:00Z", policy("high", 1, 120, 600));
    expect(slaTargetsOf(autumn).firstResponse.dueAt).toEqual(at("2026-10-26T09:00:00Z"));
  });

  it("stops the first-response target at the first public reply; resolution keeps running", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const replied = advanceSla(CALENDAR, sla, [{ kind: "first_public_reply" }], at("2026-12-07T08:45:00Z"));
    expect(replied.sla.firstResponse).toMatchObject({ clock: { state: "stopped", consumedMs: 45 * MIN }, dueAt: null });
    expect(replied.sla.resolution).toMatchObject({ clock: { state: "running" } });
    expect(replied.breaches).toEqual([]);
    expect(replied.nextCheckAt).toEqual(at("2026-12-07T16:00:00Z"));
  });

  it("records a missed target once, at its due time, and then looks at the next one", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const first = checkSla(CALENDAR, sla, at("2026-12-07T09:15:00Z"));
    expect(first.breaches).toEqual([{ target: "firstResponse", targetMins: 60, breachedAt: at("2026-12-07T09:00:00Z") }]);
    expect(first.sla.firstResponse!.breachedAt).toEqual(at("2026-12-07T09:00:00Z"));
    expect(first.nextCheckAt).toEqual(at("2026-12-07T16:00:00Z"));

    const again = checkSla(CALENDAR, first.sla, at("2026-12-07T09:20:00Z"));
    expect(again.breaches).toEqual([]);
    // A late reply still stops the clock, with the overrun kept.
    const late = advanceSla(CALENDAR, first.sla, [{ kind: "first_public_reply" }], at("2026-12-07T09:30:00Z"));
    expect(late.breaches).toEqual([]);
    expect(late.sla.firstResponse!.clock).toMatchObject({ state: "stopped", consumedMs: 90 * MIN });
  });

  it("notices a breach in the same change that would hide it (solved after the due time)", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const solved = advanceSla(CALENDAR, sla, [{ kind: "status", from: "open", to: "solved" }], at("2026-12-07T09:30:00Z"));
    expect(solved.breaches.map((b) => b.target)).toEqual(["firstResponse"]);
    expect(solved.sla.resolution!.clock.state).toBe("stopped");
    expect(solved.nextCheckAt).toBeNull();
  });

  it("does not breach exactly at the due time", () => {
    const sla = received("2026-12-07T08:00:00Z");
    expect(checkSla(CALENDAR, sla, at("2026-12-07T09:00:00Z")).breaches).toEqual([]);
  });

  it("reopening runs resolution again with the time used; first response stays stopped; closing stops both", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const replied = advanceSla(CALENDAR, sla, [{ kind: "first_public_reply" }, { kind: "status", from: "open", to: "solved" }], at("2026-12-07T08:40:00Z"));
    expect(replied.sla.resolution!.clock).toMatchObject({ state: "stopped", consumedMs: 40 * MIN });

    const reopened = advanceSla(CALENDAR, replied.sla, [{ kind: "status", from: "solved", to: "open" }], at("2026-12-09T08:00:00Z"));
    expect(reopened.sla.firstResponse!.clock.state).toBe("stopped");
    expect(reopened.sla.resolution!.clock).toMatchObject({ state: "running", consumedMs: 40 * MIN });
    // 440 minutes left from Wednesday 09:00 → 16:20 Madrid.
    expect(reopened.sla.resolution!.dueAt).toEqual(at("2026-12-09T15:20:00Z"));

    const closed = advanceSla(CALENDAR, reopened.sla, [{ kind: "status", from: "open", to: "closed" }], at("2026-12-09T09:00:00Z"));
    expect([closed.sla.firstResponse!.clock.state, closed.sla.resolution!.clock.state]).toEqual(["stopped", "stopped"]);
    expect(closed.nextCheckAt).toBeNull();
  });

  it("re-targets on a priority change, keeping the time used, the calendar and the received-time history", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const urgent = policy("urgent", 4, 30, 120);
    // 20 minutes in: urgent's 30-minute first response is due 10 minutes later.
    const moved = retargetSla(CALENDAR, sla, urgent, at("2026-12-07T08:20:00Z"));
    expect(moved.sla).toMatchObject({
      priority: "urgent",
      policyVersion: 4,
      firstResponseMins: 30,
      resolutionMins: 120,
      calendarVersion: 3,
      startedAt: sla.startedAt,
      firstResponseDueAt: sla.firstResponseDueAt,
      resolutionDueAt: sla.resolutionDueAt,
    });
    expect(moved.sla.firstResponse).toMatchObject({ targetMins: 30, dueAt: at("2026-12-07T08:30:00Z") });
    expect(moved.sla.resolution!.dueAt).toEqual(at("2026-12-07T10:00:00Z"));
    expect(moved.breaches).toEqual([]);
  });

  it("a shorter target that is already used up is breached at the moment of the change", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const moved = retargetSla(CALENDAR, sla, policy("urgent", 4, 30, 120), at("2026-12-07T08:45:00Z"));
    expect(moved.breaches).toEqual([{ target: "firstResponse", targetMins: 30, breachedAt: at("2026-12-07T08:45:00Z") }]);
    // The due time shows when the new target was reached; the breach counts from the change.
    expect(moved.sla.firstResponse!.dueAt).toEqual(at("2026-12-07T08:30:00Z"));
    expect(moved.nextCheckAt).toEqual(moved.sla.resolution!.dueAt);
  });

  it("keeps a recorded breach when a longer target arrives later", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const breached = checkSla(CALENDAR, sla, at("2026-12-07T09:10:00Z")).sla;
    const low = retargetSla(CALENDAR, breached, policy("low", 1, 1440, 7200), at("2026-12-07T09:20:00Z"));
    expect(low.breaches).toEqual([]);
    expect(low.sla.firstResponse!.breachedAt).toEqual(at("2026-12-07T09:00:00Z"));
    // Not checked again for first response; resolution is the next due time.
    expect(low.nextCheckAt).toEqual(low.sla.resolution!.dueAt);
  });

  it("reads tickets stored before clocks existed as running from startedAt", () => {
    const sla = received("2026-12-07T08:00:00Z");
    const legacy: TicketSlaDoc = { ...sla, firstResponse: undefined, resolution: undefined };
    expect(toTicketSla(legacy).firstResponse).toEqual({
      targetMins: 60,
      state: "running",
      consumedMs: 0,
      since: "2026-12-07T08:00:00.000Z",
      dueAt: "2026-12-07T09:00:00.000Z",
    });
    const replied = advanceSla(CALENDAR, legacy, [{ kind: "first_public_reply" }], at("2026-12-07T08:10:00Z"));
    expect(replied.sla.firstResponse!.clock).toMatchObject({ state: "stopped", consumedMs: 10 * MIN });
  });

  it("refuses changes dated before the clock's last change", () => {
    const sla = received("2026-12-07T08:00:00Z");
    expect(() => advanceSla(CALENDAR, sla, [{ kind: "first_public_reply" }], at("2026-12-07T07:00:00Z"))).toThrow(/time order/);
  });
});
