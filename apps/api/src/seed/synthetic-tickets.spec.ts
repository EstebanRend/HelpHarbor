import {
  TicketDetailSchema,
  TicketMessageSchema,
  TicketStatusSchema,
  type TicketStatus,
} from "@helpharbor/contracts";
import type { MessageDoc } from "../database/documents";
import { toTicketDetail, toTicketMessage } from "../tickets/presenters";
import { DEMO_TENANTS } from "./demo-identities";
import {
  SYNTHETIC_ANCHOR,
  SYNTHETIC_TICKET_COUNTS,
  buildSyntheticDataset,
  datasetDigest,
  demoSyntheticTenants,
} from "./synthetic-tickets";

describe("synthetic tickets", () => {
  const data = buildSyntheticDataset();
  const customers = new Map(data.customers.map((c) => [c._id.toHexString(), c]));
  const messagesOf = (ticketId: string) =>
    data.messages
      .filter((m) => m.ticketId.toHexString() === ticketId)
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

  it("has 400 tickets across the three demo workspaces", () => {
    expect(data.tickets).toHaveLength(400);
    expect(Object.keys(SYNTHETIC_TICKET_COUNTS).sort()).toEqual(DEMO_TENANTS.map((t) => t.slug).sort());
    for (const tenant of DEMO_TENANTS) {
      const numbers = data.tickets.filter((t) => t.tenantId.toHexString() === tenant._id).map((t) => t.number);
      expect(numbers).toEqual(Array.from({ length: SYNTHETIC_TICKET_COUNTS[tenant.slug]! }, (_, i) => i + 1));
    }
  });

  it("is identical when built twice", () => {
    const again = buildSyntheticDataset();
    expect(datasetDigest(again)).toBe(datasetDigest(data));
    expect(again.tickets[17]).toEqual(data.tickets[17]);
  });

  it("does not depend on how many tickets other workspaces get", () => {
    const fewer = buildSyntheticDataset(demoSyntheticTenants(), { ...SYNTHETIC_TICKET_COUNTS, "acme-cloud": 10 });
    const globex = (d: typeof data) => d.tickets.filter((t) => t.tenantId.toHexString() === DEMO_TENANTS[1]._id);
    expect(globex(fewer)).toEqual(globex(data));
  });

  it("uses unique ids, reply tokens, Message-IDs and customer emails", () => {
    const all = [...data.customers, ...data.tickets, ...data.messages, ...data.events].map((d) => d._id.toHexString());
    expect(new Set(all).size).toBe(all.length);
    expect(new Set(data.tickets.map((t) => `${t.tenantId.toHexString()}:${t.replyToken}`)).size).toBe(400);
    const external = data.messages.flatMap((m) => (m.externalMessageId ? [m.externalMessageId] : []));
    expect(new Set(external).size).toBe(external.length);
    const emails = data.customers.map((c) => `${c.tenantId.toHexString()}:${c.emailNormalized}`);
    expect(new Set(emails).size).toBe(emails.length);
  });

  it("only uses reserved example domains", () => {
    for (const customer of data.customers) expect(customer.emailNormalized).toMatch(/^[a-z]+\.[a-z]+@[a-z]+\.example$/);
  });

  it("presents every ticket and message through the API contracts", () => {
    for (const ticket of data.tickets) {
      const customer = customers.get(ticket.customerId.toHexString());
      expect(customer).toBeDefined();
      expect(TicketDetailSchema.safeParse(toTicketDetail(ticket, customer!, { now: new Date(), reopenWindowDays: 7 })).success).toBe(true);
    }
    for (const message of data.messages) expect(TicketMessageSchema.safeParse(toTicketMessage(message)).success).toBe(true);
  });

  it("keeps counts, activity times and ticket order consistent", () => {
    for (const ticket of data.tickets) {
      const messages = messagesOf(ticket._id.toHexString());
      expect(messages).toHaveLength(ticket.messageCount);
      expect(messages[0]!.authorType).toBe("customer");
      expect(messages[0]!.occurredAt).toEqual(ticket.createdAt);
      expect(messages.at(-1)!.occurredAt).toEqual(ticket.lastActivityAt);
      expect(ticket.lastActivityAt.getTime()).toBeLessThan(SYNTHETIC_ANCHOR.getTime());
      if (ticket.status === "new") expect(ticket.assigneeId).toBeNull();
    }
    for (const tenant of DEMO_TENANTS) {
      const created = data.tickets.filter((t) => t.tenantId.toHexString() === tenant._id).map((t) => t.createdAt.getTime());
      expect(created).toEqual([...created].sort((a, b) => a - b));
    }
  });

  it("matches the status to the conversation", () => {
    const lastPublic = (id: string) => messagesOf(id).filter((m) => m.kind === "public").at(-1)!;
    for (const ticket of data.tickets) {
      const last = lastPublic(ticket._id.toHexString());
      if (ticket.status === "new") expect(last.authorType).toBe("customer");
      if (["pending_customer", "solved", "closed"].includes(ticket.status)) expect(last.authorType).toBe("agent");
    }
  });

  it("covers every status in every workspace, with internal notes and HTML mail", () => {
    for (const tenant of DEMO_TENANTS) {
      const statuses = new Set<TicketStatus>(
        data.tickets.filter((t) => t.tenantId.toHexString() === tenant._id).map((t) => t.status),
      );
      expect([...statuses].sort()).toEqual([...TicketStatusSchema.options].sort());
    }
    const notes = data.messages.filter((m) => m.kind === "internal");
    expect(notes.length).toBeGreaterThan(50);
    for (const note of notes) {
      expect(note.authorType).toBe("agent");
      expect(note.externalMessageId).toBeNull();
    }
    expect(data.messages.filter((m) => m.bodyHtml !== null).length).toBeGreaterThan(100);
  });

  it("stores hostile HTML only after sanitizing it", () => {
    const hostile = data.messages.filter((m: MessageDoc) => m.bodyText.includes("Screenshot below."));
    expect(hostile.length).toBeGreaterThanOrEqual(9);
    for (const message of hostile) {
      expect(message.bodyHtml).not.toMatch(/<script|<img|<style|javascript:|onclick/i);
      expect(message.bodyHtml).toContain("open details");
      expect(message.bodyText).not.toMatch(/alert|display:none/);
    }
  });

  it("records a creation event per ticket and an event per message, as the console would", () => {
    const created = data.events.filter((e) => e.type === "ticket.created");
    expect(created).toHaveLength(400);
    const received = data.events.filter((e) => e.type === "message.received");
    expect(received).toHaveLength(data.messages.filter((m) => m.authorType === "customer").length);
    const sent = data.events.filter((e) => e.type === "message.sent");
    expect(sent).toHaveLength(data.messages.filter((m) => m.authorType === "agent" && m.kind === "public").length);
    const notes = data.events.filter((e) => e.type === "note.added");
    expect(notes).toHaveLength(data.messages.filter((m) => m.kind === "internal").length);
    for (const event of [...sent, ...notes]) {
      const message = data.messages.find((m) => m._id.equals(event.payload.messageId as never))!;
      expect(event.at).toEqual(message.occurredAt);
      expect(event.actor).toEqual({ type: "user", id: message.authorUserId });
    }
  });

  it("solves a ticket before closing it, so reports see its resolution", () => {
    const changed = data.events.filter((e) => e.type === "ticket.status_changed");
    const closed = data.tickets.filter((t) => t.status === "closed").length;
    expect(closed).toBeGreaterThan(0);
    expect(changed).toHaveLength(data.tickets.filter((t) => t.status !== "new").length + closed);
    for (const ticket of data.tickets.filter((t) => t.status === "closed")) {
      const steps = changed.filter((e) => e.ticketId.equals(ticket._id)).map((e) => [e.payload.from, e.payload.to]);
      expect(steps).toEqual([["new", "solved"], ["solved", "closed"]]);
    }
  });
});
