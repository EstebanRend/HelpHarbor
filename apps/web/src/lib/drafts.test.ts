import type { ReplyDraft } from "@helpharbor/contracts";
import { describe, expect, it, vi } from "vitest";
import { draftForComposer, draftSegments, insertDraft, loadDrafts, requestDraft } from "./drafts";

const TICKET = "6741a0000000000000000abc";
const citation = {
  marker: 1,
  articleId: "6741a0000000000000000a01",
  articleVersion: 3,
  chunkId: "6741a0000000000000000c01",
  heading: "Annual plan refunds",
  excerpt: "Annual plans are refunded pro rata.",
};
const draft: ReplyDraft = {
  id: "6741a0000000000000000d01",
  ticketId: TICKET,
  ticketVersion: 2,
  status: "ready",
  label: "AI draft – review before sending",
  body: "Hello,\n\nAnnual plans are refunded pro rata [1]. Invoices are in Billing. [2]",
  citations: [citation],
  uncitedSentences: [],
  unsupportedQuestions: [],
  failureCode: null,
  retrieval: { mode: "local", embeddingModel: "mock-hash-embed-1@256", sources: 2 },
  model: null,
  createdAt: new Date(0).toISOString(),
};

describe("draftSegments", () => {
  it("splits the body around markers and pairs them with citations", () => {
    expect(draftSegments(draft)).toEqual([
      { kind: "text", text: "Hello,\n\nAnnual plans are refunded pro rata " },
      { kind: "citation", marker: 1, citation },
      { kind: "text", text: ". Invoices are in Billing. " },
      { kind: "citation", marker: 2, citation: null },
    ]);
    expect(draftSegments({ body: null, citations: [] })).toEqual([]);
  });
});

describe("draftForComposer", () => {
  it("removes markers and the spaces they leave", () => {
    expect(draftForComposer(draft.body!)).toBe("Hello,\n\nAnnual plans are refunded pro rata. Invoices are in Billing.");
    expect(draftForComposer("Refunds [1], invoices [2] [3] and VAT [4]!")).toBe("Refunds, invoices and VAT!");
  });
});

describe("insertDraft", () => {
  it("fills an empty composer and appends below existing text", () => {
    expect(insertDraft("  ", "Draft")).toBe("Draft");
    expect(insertDraft("Hi Dana,\n", "Draft")).toBe("Hi Dana,\n\nDraft");
  });
});

describe("draft API calls", () => {
  it("posts with the CSRF token and parses the draft", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(draft), { status: 201 }));
    const result = await requestDraft(TICKET, "csrf-token", fetchImpl as unknown as typeof fetch);
    expect(result).toEqual({ state: "ok", data: draft });
    const [path, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(path).toBe(`/api/v1/tickets/${TICKET}/ai/drafts`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["x-csrf-token"]).toBe("csrf-token");
  });

  it("maps errors, sign-outs and network failures", async () => {
    const conflict = vi.fn(async () => new Response(JSON.stringify({ error: { code: "ticket_closed", message: "closed" } }), { status: 409 }));
    expect(await requestDraft(TICKET, "t", conflict as unknown as typeof fetch)).toEqual({ state: "failed", status: 409, code: "ticket_closed" });
    const signedOut = vi.fn(async () => new Response("{}", { status: 401 }));
    expect(await loadDrafts(TICKET, signedOut as unknown as typeof fetch)).toEqual({ state: "unauthenticated" });
    const offline = vi.fn(async () => {
      throw new TypeError("offline");
    });
    expect(await loadDrafts(TICKET, offline as unknown as typeof fetch)).toEqual({ state: "failed", status: 0, code: "network_error" });
    const odd = vi.fn(async () => new Response(JSON.stringify({ drafts: [{ id: "x" }] }), { status: 200 }));
    expect(await loadDrafts(TICKET, odd as unknown as typeof fetch)).toEqual({ state: "failed", status: 200, code: "unexpected_payload" });
  });
});
