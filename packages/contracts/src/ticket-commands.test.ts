import { describe, expect, it } from "vitest";
import {
  TICKET_STATUS_TRANSITIONS,
  TicketReplySchema,
  TicketUpdateSchema,
  allowedStatusChanges,
  reopenWindowEndsAt,
  statusChangeProblem,
} from "./ticket-commands";
import { TicketStatusSchema } from "./tickets";

const now = new Date("2026-12-04T12:00:00Z");
const rules = (solvedAt: Date | null) => ({ solvedAt, now, reopenWindowDays: 7 });

describe("ticket status machine", () => {
  it("never moves back to new and never leaves closed", () => {
    for (const from of TicketStatusSchema.options) {
      expect(TICKET_STATUS_TRANSITIONS[from]).not.toContain("new");
      expect(TICKET_STATUS_TRANSITIONS[from]).not.toContain(from);
    }
    expect(TICKET_STATUS_TRANSITIONS.closed).toEqual([]);
    expect(statusChangeProblem("closed", "open", rules(null))).toBe("ticket_closed");
  });

  it("only closes solved tickets", () => {
    for (const from of TicketStatusSchema.options.filter((s) => s !== "solved" && s !== "closed")) {
      expect(statusChangeProblem(from, "closed", rules(null))).toBe("invalid_transition");
    }
    expect(statusChangeProblem("solved", "closed", rules(null))).toBeNull();
  });

  it("reopens a solved ticket up to the last millisecond of the window", () => {
    const solvedAt = new Date("2026-11-27T12:00:00Z");
    expect(reopenWindowEndsAt(solvedAt, 7).toISOString()).toBe("2026-12-04T12:00:00.000Z");
    expect(statusChangeProblem("solved", "open", rules(solvedAt))).toBeNull();
    const justLate = { ...rules(solvedAt), now: new Date("2026-12-04T12:00:00.001Z") };
    expect(statusChangeProblem("solved", "open", justLate)).toBe("reopen_window_expired");
    expect(statusChangeProblem("solved", "open", rules(null))).toBe("reopen_window_expired");
    expect(statusChangeProblem("solved", "open", { ...rules(now), reopenWindowDays: 0 })).toBeNull();
  });

  it("lists the moves the console may offer", () => {
    expect(allowedStatusChanges("new", rules(null))).toEqual(["open", "pending_customer", "on_hold", "solved"]);
    expect(allowedStatusChanges("solved", rules(new Date("2026-11-01T00:00:00Z")))).toEqual(["closed"]);
    expect(allowedStatusChanges("solved", rules(new Date("2026-12-03T00:00:00Z")))).toEqual(["open", "closed"]);
    expect(allowedStatusChanges("closed", rules(null))).toEqual([]);
  });
});

describe("reply and update commands", () => {
  it("normalizes line endings and trims the reply, refusing blank text and extra fields", () => {
    expect(TicketReplySchema.parse({ kind: "internal", bodyText: "  a\r\nb\rc \n" }).bodyText).toBe("a\nb\nc");
    expect(TicketReplySchema.safeParse({ kind: "public", bodyText: " \r\n " }).success).toBe(false);
    expect(TicketReplySchema.safeParse({ kind: "public", bodyText: "x", authorName: "CEO" }).success).toBe(false);
    expect(TicketReplySchema.safeParse({ kind: "draft", bodyText: "x" }).success).toBe(false);
  });

  it("needs at least one change and accepts null to unassign", () => {
    expect(TicketUpdateSchema.safeParse({}).success).toBe(false);
    expect(TicketUpdateSchema.parse({ assigneeId: null })).toEqual({ assigneeId: null });
    expect(TicketUpdateSchema.safeParse({ tenantId: "6741a0000000000000000001", priority: "low" }).success).toBe(false);
  });
});
