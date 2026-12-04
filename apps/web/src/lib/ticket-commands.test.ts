import type { MacroRender, TicketDetail, TicketMessage, TicketTimelineEntry } from "@helpharbor/contracts";
import { describe, expect, it } from "vitest";
import {
  applyMacro,
  changedFields,
  conflictMessage,
  describeTimelineEntry,
  newIdempotencyKey,
  renderMacro,
  sendReply,
  ticketEtag,
  updateTicket,
} from "./ticket-commands";

const ID = "6741a0000000000000000abc";
const ME = "6741a0000000000000000103";
const PEDRO = "6741a0000000000000000104";
const CSRF = "c".repeat(43);

const detail: TicketDetail = {
  id: ID,
  number: 7,
  subject: "Invoice question",
  status: "open",
  priority: "normal",
  channel: "email",
  customer: { id: "6741a0000000000000000ccc", email: "dana.pike@northwind.example", displayName: "Dana Pike" },
  assigneeId: null,
  messageCount: 3,
  version: 4,
  createdAt: "2026-11-20T09:00:00.000Z",
  lastActivityAt: "2026-11-20T10:00:00.000Z",
  followUpOfTicketId: null,
  updatedAt: "2026-11-20T10:00:00.000Z",
  firstRespondedAt: null,
  solvedAt: null,
  allowedStatuses: ["pending_customer", "on_hold", "solved"],
  sla: null,
};

const message: TicketMessage = {
  id: "6741a0000000000000000ddd",
  ticketId: ID,
  kind: "public",
  direction: "outbound",
  authorType: "agent",
  authorName: "Ana Gómez",
  subject: "Re: Invoice question",
  bodyText: "Done.",
  bodyHtml: null,
  occurredAt: "2026-11-20T10:05:00.000Z",
  receivedAt: "2026-11-20T10:05:00.000Z",
};

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("ticket commands from the browser", () => {
  it("sends a reply with If-Match, Idempotency-Key and the CSRF token", async () => {
    const { impl, calls } = fakeFetch(201, { replayed: false, message, ticket: { ...detail, version: 5 } });
    const result = await sendReply(ID, 4, "reply-abc12345", { kind: "public", bodyText: "Done." }, CSRF, impl);
    expect(result.state).toBe("ok");
    expect(calls[0]?.url).toBe(`/api/v1/tickets/${ID}/messages`);
    expect(calls[0]?.init.method).toBe("POST");
    expect(calls[0]?.init.headers).toMatchObject({
      "if-match": `"${ID}.4"`,
      "idempotency-key": "reply-abc12345",
      "x-csrf-token": CSRF,
    });
  });

  it("turns 409 version_conflict into a conflict with the latest ticket", async () => {
    const latest = { ticket: { ...detail, version: 6, messageCount: 5 }, messages: [message] };
    const { impl } = fakeFetch(409, { error: { code: "version_conflict", message: "changed" }, latest });
    const result = await updateTicket(ID, 4, { priority: "high" }, CSRF, impl);
    expect(result).toEqual({ state: "conflict", latest });
    if (result.state === "conflict") {
      expect(conflictMessage(result.latest, 3)).toBe(
        "While you were working, 2 new messages arrived. The ticket has been reloaded; review it and try again. Your text is kept.",
      );
    }
  });

  it("reports refusals by code, a lost session and network failures", async () => {
    expect(await updateTicket(ID, 4, { status: "closed" }, CSRF, fakeFetch(409, { error: { code: "invalid_transition", message: "x" } }).impl)).toEqual({
      state: "failed",
      status: 409,
      code: "invalid_transition",
    });
    expect((await updateTicket(ID, 4, { status: "open" }, CSRF, fakeFetch(401, {}).impl)).state).toBe("unauthenticated");
    const offline = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect(await sendReply(ID, 4, "reply-abc12345", { kind: "internal", bodyText: "x" }, CSRF, offline)).toEqual({
      state: "failed",
      status: 0,
      code: "network_error",
    });
  });

  it("builds ETags and idempotency keys", () => {
    expect(ticketEtag(ID, 12)).toBe(`"${ID}.12"`);
    expect(newIdempotencyKey(() => "1234-abcd")).toBe("reply-1234-abcd");
    expect(newIdempotencyKey()).toMatch(/^reply-[0-9a-f-]{36}$/);
  });

  it("sends only the fields the agent changed", () => {
    expect(changedFields(detail, { status: "open", priority: "normal", assigneeId: null })).toBeNull();
    expect(changedFields(detail, { status: "solved", priority: "normal", assigneeId: ME })).toEqual({
      status: "solved",
      assigneeId: ME,
    });
    expect(changedFields({ ...detail, assigneeId: ME }, { status: "open", priority: "high", assigneeId: null })).toEqual({
      priority: "high",
      assigneeId: null,
    });
  });
});

describe("describeTimelineEntry", () => {
  const names = new Map([[PEDRO, "Pedro Lara"]]);
  const entry = (overrides: Partial<TicketTimelineEntry>): TicketTimelineEntry => ({
    id: "6741a0000000000000000eee",
    type: "ticket.status_changed",
    at: "2026-11-20T10:00:00.000Z",
    actor: { type: "user", id: ME, name: "Ana Gómez" },
    from: null,
    to: null,
    messageId: null,
    reason: null,
    ...overrides,
  });

  it("describes status, priority and assignment changes in plain words", () => {
    expect(describeTimelineEntry(entry({ from: "solved", to: "open" }), names, ME)).toBe("changed status from Solved to Open");
    expect(describeTimelineEntry(entry({ type: "ticket.priority_changed", from: "normal", to: "urgent" }), names, ME)).toBe(
      "changed priority from Normal to Urgent",
    );
    expect(describeTimelineEntry(entry({ type: "ticket.assigned", from: null, to: ME }), names, ME)).toBe("assigned you");
    expect(describeTimelineEntry(entry({ type: "ticket.assigned", from: ME, to: PEDRO }), names, ME)).toBe(
      "reassigned from you to Pedro Lara",
    );
    expect(describeTimelineEntry(entry({ type: "ticket.assigned", from: "6741a0000000000000000999", to: null }), names, ME)).toBe(
      "unassigned a former member",
    );
  });

  it("describes messages without quoting them", () => {
    expect(describeTimelineEntry(entry({ type: "message.sent" }), names, ME)).toBe("sent a public reply");
    expect(describeTimelineEntry(entry({ type: "note.added" }), names, ME)).toBe("added an internal note");
    expect(describeTimelineEntry(entry({ type: "message.received" }), names, ME)).toBe("wrote in by email");
  });
});

describe("macros in the composer", () => {
  const MACRO = "6741b0000000001000000001";
  const rendered: MacroRender = {
    macroId: MACRO,
    macroVersion: 2,
    kind: "public",
    bodyText: "Hi Dana,\n\nYou can download invoices under Billing.",
    statusAfter: "pending_customer",
    statusAfterAllowed: true,
  };

  it("asks the server to fill the macro in for this ticket, without caching", async () => {
    let seen: { url: string; init?: RequestInit } | null = null;
    const fake = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return new Response(JSON.stringify(rendered), { status: 200 });
    }) as typeof fetch;
    expect(await renderMacro(ID, MACRO, fake)).toEqual({ state: "ok", data: rendered });
    expect(seen!.url).toBe(`/api/v1/tickets/${ID}/macros/${MACRO}/render`);
    expect(seen!.init?.cache).toBe("no-store");
    expect(seen!.init?.method).toBeUndefined();
  });

  it("reports refusals by code", async () => {
    const refuse = (status: number, code: string) =>
      (async () => new Response(JSON.stringify({ error: { code, message: "no" } }), { status })) as unknown as typeof fetch;
    expect(await renderMacro(ID, MACRO, refuse(409, "ticket_closed"))).toEqual({ state: "failed", status: 409, code: "ticket_closed" });
    expect(await renderMacro(ID, MACRO, refuse(404, "not_found"))).toEqual({ state: "failed", status: 404, code: "not_found" });
    expect(await renderMacro(ID, MACRO, refuse(401, "unauthenticated"))).toEqual({ state: "unauthenticated" });
    const offline = (async () => {
      throw new TypeError("offline");
    }) as unknown as typeof fetch;
    expect(await renderMacro(ID, MACRO, offline)).toEqual({ state: "failed", status: 0, code: "network_error" });
  });

  it("fills an empty draft and takes the macro's kind and status", () => {
    const { draft, note } = applyMacro({ kind: "internal", text: "  ", statusAfter: "" }, rendered);
    expect(draft).toEqual({ kind: "public", text: rendered.bodyText, statusAfter: "pending_customer" });
    expect(note).toBeNull();
  });

  it("adds the macro below what the agent already wrote", () => {
    const { draft } = applyMacro({ kind: "public", text: "Thanks for waiting.\n\n", statusAfter: "solved" }, { ...rendered, statusAfter: null });
    expect(draft).toEqual({ kind: "public", text: `Thanks for waiting.\n\n${rendered.bodyText}`, statusAfter: "solved" });
  });

  it("leaves the status alone, and says so, when the ticket can't move to the macro's status", () => {
    const { draft, note } = applyMacro({ kind: "public", text: "", statusAfter: "on_hold" }, { ...rendered, statusAfterAllowed: false });
    expect(draft.statusAfter).toBe("on_hold");
    expect(note).toContain("Pending customer");
  });
});
