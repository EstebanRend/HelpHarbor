import { describe, expect, it } from "vitest";
import {
  PresenceChangedSchema,
  PresenceHeartbeatSchema,
  REALTIME_CLIENT_EVENTS,
  REALTIME_PATH,
  REALTIME_SERVER_EVENTS,
  RealtimeAckSchema,
  LIVE_EVENT_TYPES,
  TicketJoinAckSchema,
  TicketLiveEventSchema,
  TicketRoomRequestSchema,
} from "./realtime";

const TICKET = "6741a0000000000000000abc";

describe("realtime contracts", () => {
  it("serves sockets under the versioned API prefix", () => {
    expect(REALTIME_PATH.startsWith("/api/v1/")).toBe(true);
  });

  it("uses distinct event names", () => {
    const names = [...Object.values(REALTIME_CLIENT_EVENTS), ...Object.values(REALTIME_SERVER_EVENTS)];
    expect(new Set(names).size).toBe(names.length);
  });

  it("accepts only a ticket id when joining a room", () => {
    expect(TicketRoomRequestSchema.safeParse({ ticketId: TICKET }).success).toBe(true);
    expect(TicketRoomRequestSchema.safeParse({ ticketId: "not-an-id" }).success).toBe(false);
    // The tenant always comes from the session, so a client-sent tenant is refused rather than ignored.
    expect(TicketRoomRequestSchema.safeParse({ ticketId: TICKET, tenantId: TICKET }).success).toBe(false);
    expect(TicketRoomRequestSchema.safeParse(TICKET).success).toBe(false);
  });

  it("limits heartbeats to known activities", () => {
    expect(PresenceHeartbeatSchema.safeParse({ ticketId: TICKET, activity: "replying" }).success).toBe(true);
    expect(PresenceHeartbeatSchema.safeParse({ ticketId: TICKET, activity: "typing" }).success).toBe(false);
    expect(PresenceHeartbeatSchema.safeParse({ ticketId: TICKET }).success).toBe(false);
  });

  it("describes presence and acknowledgements", () => {
    const presence = {
      ticketId: TICKET,
      viewers: [{ userId: "6741a0000000000000000101", displayName: "Marta Ruiz", activity: "viewing", since: "2026-12-08T10:00:00.000Z" }],
    };
    expect(PresenceChangedSchema.parse(presence)).toEqual(presence);
    expect(TicketJoinAckSchema.parse({ ok: true, presence, heartbeatSeconds: 10 }).ok).toBe(true);
    expect(TicketJoinAckSchema.safeParse({ ok: true, presence }).success).toBe(false);
    expect(RealtimeAckSchema.parse({ ok: false, error: { code: "not_joined", message: "x" } }).ok).toBe(false);
    expect(RealtimeAckSchema.safeParse({ ok: false, error: { code: "teapot", message: "x" } }).success).toBe(false);
  });

  it("describes live events as notices without ticket content", () => {
    const event = {
      eventId: "6741a0000000000000000def",
      type: "message.created",
      ticketId: TICKET,
      ticketVersion: 3,
      occurredAt: "2026-12-08T10:00:00.000Z",
    };
    expect(TicketLiveEventSchema.parse(event)).toEqual(event);
    expect(TicketLiveEventSchema.safeParse({ ...event, ticketVersion: null }).success).toBe(true);
    expect(TicketLiveEventSchema.safeParse({ ...event, type: "ticket.deleted" }).success).toBe(false);
    expect(TicketLiveEventSchema.safeParse({ ...event, ticketVersion: 0 }).success).toBe(false);
    expect(LIVE_EVENT_TYPES).toContain("sla.breached");
  });
});
