import { ObjectId } from "mongodb";
import type { OutboxEventDoc } from "../database/documents";
import { toLiveEvent } from "./outbox-relay";

const base = (overrides: Partial<OutboxEventDoc>): OutboxEventDoc => ({
  _id: new ObjectId("6741a0000000000000000def"),
  tenantId: new ObjectId(),
  type: "ticket.updated",
  aggregateId: new ObjectId("6741a0000000000000000abc"),
  payload: {},
  createdAt: new Date("2026-12-08T10:00:00.000Z"),
  publishedAt: null,
  ...overrides,
});

describe("toLiveEvent", () => {
  it("names the ticket and the version it reached, and nothing from the payload", () => {
    const event = toLiveEvent(
      base({ type: "message.created", payload: { messageId: new ObjectId(), kind: "internal", ticketVersion: 4 } }),
    );
    expect(event).toEqual({
      eventId: "6741a0000000000000000def",
      type: "message.created",
      ticketId: "6741a0000000000000000abc",
      ticketVersion: 4,
      occurredAt: "2026-12-08T10:00:00.000Z",
    });
  });

  it("reads `version` for the other event types", () => {
    expect(toLiveEvent(base({ type: "sla.breached", payload: { target: "first_response", version: 9 } }))?.ticketVersion).toBe(9);
    expect(toLiveEvent(base({ type: "ticket.created", payload: { number: 3, version: 1 } }))?.ticketVersion).toBe(1);
  });

  it("leaves the version out when it is missing or not a positive integer", () => {
    for (const payload of [{}, { version: "3" }, { version: 0 }, { version: 2.5 }, { ticketVersion: null }]) {
      expect(toLiveEvent(base({ payload }))?.ticketVersion).toBeNull();
    }
  });

  it("skips types the clients do not know", () => {
    expect(toLiveEvent(base({ type: "ticket.merged" as OutboxEventDoc["type"] }))).toBeNull();
  });
});
