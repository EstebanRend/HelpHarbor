import type { TicketMessage } from "@helpharbor/contracts";
import { describe, expect, it } from "vitest";
import {
  assigneeLabel,
  audienceLabel,
  consoleHref,
  countByKind,
  filterMessages,
  formatAge,
  formatDateTime,
  formattedMessageDocument,
  parseConsoleState,
} from "./tickets";

const ID = "6741a0000000000000000abc";

function message(overrides: Partial<TicketMessage>): TicketMessage {
  return {
    id: "6741a0000000000000000001",
    ticketId: ID,
    kind: "public",
    direction: "inbound",
    authorType: "customer",
    authorName: "Dana Pike",
    subject: "Invoice",
    bodyText: "Hello",
    bodyHtml: null,
    occurredAt: "2026-11-20T09:00:00.000Z",
    receivedAt: "2026-11-20T09:00:01.000Z",
    ...overrides,
  };
}

describe("parseConsoleState", () => {
  it("defaults to the active view with everything shown", () => {
    expect(parseConsoleState({})).toEqual({ view: "active", show: "all" });
  });

  it("reads a full state", () => {
    expect(parseConsoleState({ view: "mine", cursor: "abc_-1", ticket: ID, messages: "m1", show: "internal" })).toEqual({
      view: "mine",
      cursor: "abc_-1",
      ticket: ID,
      messages: "m1",
      show: "internal",
    });
  });

  it("drops malformed or repeated values instead of passing them to the API", () => {
    expect(
      parseConsoleState({ view: "deleted", cursor: "a b", ticket: "../etc", messages: "x", show: "secret" }),
    ).toEqual({ view: "active", show: "all" });
    expect(parseConsoleState({ view: ["mine", "all"], ticket: [ID] })).toEqual({ view: "active", show: "all" });
    expect(parseConsoleState({ cursor: "x".repeat(513) })).toEqual({ view: "active", show: "all" });
  });

  it("ignores a message cursor without a ticket", () => {
    expect(parseConsoleState({ messages: "m1" })).toEqual({ view: "active", show: "all" });
  });
});

describe("consoleHref", () => {
  it("leaves defaults out", () => {
    expect(consoleHref({})).toBe("/console");
    expect(consoleHref({ view: "active", show: "all" })).toBe("/console");
  });

  it("round-trips through parseConsoleState", () => {
    const state = { view: "waiting", cursor: "c1", ticket: ID, messages: "m2", show: "public" } as const;
    const href = consoleHref(state);
    expect(href).toBe(`/console?view=waiting&cursor=c1&ticket=${ID}&messages=m2&show=public`);
    expect(parseConsoleState(Object.fromEntries(new URL(href, "http://x").searchParams))).toEqual(state);
  });

  it("only keeps conversation settings while a ticket is open", () => {
    expect(consoleHref({ view: "all", messages: "m2", show: "internal" })).toBe("/console?view=all");
  });
});

describe("message helpers", () => {
  const conversation = [
    message({ id: "6741a0000000000000000001" }),
    message({ id: "6741a0000000000000000002", kind: "internal", direction: "outbound", authorType: "agent" }),
    message({ id: "6741a0000000000000000003", direction: "outbound", authorType: "agent" }),
  ];

  it("filters by audience and counts each kind", () => {
    expect(filterMessages(conversation, "all")).toHaveLength(3);
    expect(filterMessages(conversation, "internal").map((m) => m.id)).toEqual(["6741a0000000000000000002"]);
    expect(filterMessages(conversation, "public")).toHaveLength(2);
    expect(countByKind(conversation)).toEqual({ public: 2, internal: 1 });
  });

  it("labels who can see each message", () => {
    expect(audienceLabel(conversation[0]!)).toBe("From the customer");
    expect(audienceLabel(conversation[1]!)).toMatch(/^Internal note · only your team/);
    expect(audienceLabel(conversation[2]!)).toBe("Public reply · sent to the customer");
  });
});

describe("formatting", () => {
  it("shows times in the workspace time zone", () => {
    expect(formatDateTime("2026-11-20T09:15:00.000Z", "Europe/Madrid")).toBe("20 Nov 2026, 10:15");
    expect(formatDateTime("2026-11-20T09:15:00.000Z", "America/Bogota")).toBe("20 Nov 2026, 04:15");
  });

  it("shortens ages", () => {
    const now = new Date("2026-11-30T12:00:00.000Z");
    expect(formatAge("2026-11-30T11:59:40.000Z", now, "UTC")).toBe("now");
    expect(formatAge("2026-11-30T11:48:00.000Z", now, "UTC")).toBe("12 min");
    expect(formatAge("2026-11-30T07:00:00.000Z", now, "UTC")).toBe("5 h");
    expect(formatAge("2026-11-27T12:00:00.000Z", now, "UTC")).toBe("3 d");
    expect(formatAge("2026-10-02T12:00:00.000Z", now, "UTC")).toBe("2 Oct");
  });

  it("names the assignee relative to the viewer", () => {
    expect(assigneeLabel(null, ID)).toBe("Unassigned");
    expect(assigneeLabel(ID, ID)).toBe("You");
    expect(assigneeLabel("6741a0000000000000000def", ID)).toBe("Another teammate");
  });
});

describe("formattedMessageDocument", () => {
  it("wraps sanitized HTML in a document that blocks scripts and remote loads", () => {
    const doc = formattedMessageDocument("<p>Hi</p>");
    expect(doc).toContain("default-src 'none'");
    expect(doc).not.toContain("script-src");
    expect(doc).toContain("<body><p>Hi</p></body>");
  });
});
