import { describe, expect, it } from "vitest";
import {
  SLA_TARGET_MAX_MINUTES,
  SlaCalendarInputSchema,
  SlaPolicyInputSchema,
  slaCalendarEtag,
  slaPolicyEtag,
  TicketSlaSchema,
} from "./index";

describe("SLA contracts", () => {
  it("fills closed days and an empty holiday list", () => {
    const parsed = SlaCalendarInputSchema.parse({ timeZone: " Europe/Madrid ", weekly: { mon: [{ start: "09:00", end: "18:00" }] } });
    expect(parsed).toEqual({
      timeZone: "Europe/Madrid",
      weekly: { mon: [{ start: "09:00", end: "18:00" }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] },
      holidays: [],
    });
  });

  it("refuses unknown weekdays and fields, and too many windows", () => {
    expect(SlaCalendarInputSchema.safeParse({ timeZone: "UTC", weekly: { monday: [] } }).success).toBe(false);
    expect(SlaCalendarInputSchema.safeParse({ timeZone: "UTC", weekly: {}, tenantId: "x" }).success).toBe(false);
    const seven = Array.from({ length: 7 }, () => ({ start: "09:00", end: "10:00" }));
    expect(SlaCalendarInputSchema.safeParse({ timeZone: "UTC", weekly: { mon: seven } }).success).toBe(false);
  });

  it("needs whole-minute targets with resolution not shorter than first response", () => {
    expect(SlaPolicyInputSchema.safeParse({ firstResponseMins: 60, resolutionMins: 60 }).success).toBe(true);
    const shorter = SlaPolicyInputSchema.safeParse({ firstResponseMins: 120, resolutionMins: 60 });
    expect(shorter.success).toBe(false);
    expect(shorter.error?.issues[0]?.path).toEqual(["resolutionMins"]);
    for (const minutes of [0, 2.5, SLA_TARGET_MAX_MINUTES + 1]) {
      expect(SlaPolicyInputSchema.safeParse({ firstResponseMins: minutes, resolutionMins: SLA_TARGET_MAX_MINUTES }).success).toBe(false);
    }
  });

  it("formats version ETags", () => {
    expect(slaCalendarEtag(0)).toBe('"sla-calendar.0"');
    expect(slaPolicyEtag("urgent", 3)).toBe('"sla-policy.urgent.3"');
  });

  it("describes a ticket's SLA snapshot with a live clock per target", () => {
    const snapshot = {
      priority: "high",
      policyVersion: 2,
      calendarVersion: 1,
      firstResponseMins: 240,
      resolutionMins: 1440,
      startedAt: "2026-11-20T16:30:00.000Z",
      firstResponseDueAt: "2026-11-23T11:30:00.000Z",
      resolutionDueAt: "2026-11-25T16:30:00.000Z",
      firstResponse: {
        targetMins: 240,
        state: "stopped",
        consumedMs: 5_400_000,
        since: "2026-11-23T09:00:00.000Z",
        dueAt: null,
      },
      resolution: {
        targetMins: 1440,
        state: "paused",
        consumedMs: 7_200_000,
        since: "2026-11-23T10:00:00.000Z",
        dueAt: null,
      },
    };
    expect(TicketSlaSchema.safeParse(snapshot).success).toBe(true);
    // The clocks are part of the contract, not optional extras.
    const { resolution: _omitted, ...withoutResolution } = snapshot;
    expect(TicketSlaSchema.safeParse(withoutResolution).success).toBe(false);
    expect(
      TicketSlaSchema.safeParse({ ...snapshot, firstResponse: { ...snapshot.firstResponse, state: "expired" } }).success,
    ).toBe(false);
  });
});
