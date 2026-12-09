import type { TicketSla, TriagePreview, TriageSuggestion } from "@helpharbor/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  confidenceLabel,
  currentSuggestion,
  decideSuggestion,
  languageLabel,
  loadPreview,
  requestTriage,
  slaConsequence,
  sourceLabel,
} from "./triage";

const TICKET = "6741a0000000000000000abc";
const CSRF = "c".repeat(43);

const suggestion: TriageSuggestion = {
  id: "6741a0000000000000000def",
  ticketId: TICKET,
  jobId: "triage-6741a0000000000000000def",
  status: "pending",
  source: "model",
  ruleId: null,
  categoryId: "billing",
  priority: "high",
  language: "es",
  confidence: 0.62,
  reasons: ["Mentions a double charge"],
  failureCode: null,
  model: { provider: "mock", modelId: "mock-triage-1", promptVersion: "triage.v1", inputTokens: 10, outputTokens: 5, latencyMs: 0 },
  ticketVersion: 2,
  decision: null,
  requestedAt: "2026-12-09T10:00:00.000Z",
  completedAt: "2026-12-09T10:00:01.000Z",
};

const running = (dueAt: string, targetMins: number) => ({
  targetMins,
  state: "running" as const,
  consumedMs: 600_000,
  since: "2026-12-09T09:00:00.000Z",
  dueAt,
});

const sla = (priority: "normal" | "high", first: string, resolution: string): TicketSla => ({
  priority,
  policyVersion: 1,
  calendarVersion: 1,
  firstResponseMins: priority === "normal" ? 480 : 240,
  resolutionMins: priority === "normal" ? 2880 : 1440,
  startedAt: "2026-12-09T09:00:00.000Z",
  firstResponseDueAt: first,
  resolutionDueAt: resolution,
  firstResponse: running(first, priority === "normal" ? 480 : 240),
  resolution: running(resolution, priority === "normal" ? 2880 : 1440),
});

function preview(overrides: Partial<TriagePreview> = {}): TriagePreview {
  return {
    suggestion,
    ticket: { id: TICKET, version: 2, priority: "normal" },
    ticketChanged: false,
    priorityChange: true,
    sla: {
      current: sla("normal", "2026-12-09T17:00:00.000Z", "2026-12-15T17:00:00.000Z"),
      suggested: sla("high", "2026-12-09T13:00:00.000Z", "2026-12-11T17:00:00.000Z"),
      breachesNow: [],
    },
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("triage labels", () => {
  it("puts confidence in words and treats rule matches as certain", () => {
    expect(confidenceLabel(suggestion)).toBe("Medium confidence (62 %)");
    expect(confidenceLabel({ ...suggestion, confidence: 0.91 })).toBe("High confidence (91 %)");
    expect(confidenceLabel({ ...suggestion, confidence: 0.2 })).toBe("Low confidence (20 %)");
    expect(confidenceLabel({ ...suggestion, source: "rules", confidence: 1 })).toBe("Rule match");
  });

  it("names the source and the language", () => {
    expect(sourceLabel(suggestion)).toBe("AI model mock-triage-1 · prompt triage.v1");
    expect(sourceLabel({ ...suggestion, source: "rules", ruleId: "TRIAGE-BILL-01", model: null })).toBe("Keyword rule TRIAGE-BILL-01");
    expect(languageLabel("es")).toBe("Spanish");
    expect(languageLabel("und")).toBe("Language unclear");
    expect(languageLabel("it")).toBe("IT");
  });

  it("shows the newest suggestion", () => {
    expect(currentSuggestion([])).toBeNull();
    expect(currentSuggestion([suggestion, { ...suggestion, id: "6741a0000000000000000fff", status: "superseded" }])?.id).toBe(suggestion.id);
  });
});

describe("slaConsequence", () => {
  it("lists each target before and after accepting, in the workspace time zone", () => {
    const rows = slaConsequence(preview(), "Europe/Madrid");
    expect(rows?.map((r) => [r.label, r.changed, r.breachNow])).toEqual([
      ["First response", true, false],
      ["Resolution", true, false],
    ]);
    expect(rows?.[0]?.now).toContain("480 business min target");
    expect(rows?.[0]?.after).toContain("240 business min target");
    expect(rows?.[0]?.after).toMatch(/14:00/);
  });

  it("flags targets that would be breached at once and describes stopped or paused clocks", () => {
    const base = preview();
    const suggested = {
      ...base.sla!.suggested,
      firstResponse: { ...base.sla!.suggested.firstResponse, state: "stopped" as const, dueAt: null },
      resolution: { ...base.sla!.suggested.resolution, dueAt: null },
    };
    const rows = slaConsequence(preview({ sla: { ...base.sla!, suggested, breachesNow: ["resolution"] } }), "UTC");
    expect(rows?.[0]?.after).toBe("Done (stopped)");
    expect(rows?.[1]).toMatchObject({ breachNow: true, after: "Already used up · 1440 business min target" });
    const paused = { ...base.sla!.current, resolution: { ...base.sla!.current.resolution, state: "paused" as const, dueAt: null } };
    expect(slaConsequence(preview({ sla: { ...base.sla!, current: paused } }), "UTC")?.[1]?.now).toBe("Paused · 2880 business min target");
  });

  it("is null for a ticket without SLA terms", () => {
    expect(slaConsequence(preview({ sla: null }), "UTC")).toBeNull();
  });
});

describe("triage calls", () => {
  it("accepts with the ticket version as If-Match and the CSRF token", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(409, { error: { code: "version_conflict", message: "x" } }));
    const result = await decideSuggestion(TICKET, 4, suggestion.id, { decision: "accept" }, CSRF, fetchImpl);
    expect(result).toEqual({ state: "conflict", code: "version_conflict" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(`/api/v1/tickets/${TICKET}/ai/triage/${suggestion.id}/decision`);
    expect(init?.method).toBe("POST");
    expect(init?.headers).toMatchObject({ "if-match": `"${TICKET}.4"`, "x-csrf-token": CSRF });
    expect(JSON.parse(init?.body as string)).toEqual({ decision: "accept" });
  });

  it("rejects without If-Match and reports a decided suggestion as a conflict", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(409, { error: { code: "suggestion_not_pending", message: "x" } }));
    const result = await decideSuggestion(TICKET, 4, suggestion.id, { decision: "reject", reason: "Not billing" }, CSRF, fetchImpl);
    expect(result).toEqual({ state: "conflict", code: "suggestion_not_pending" });
    expect(fetchImpl.mock.calls[0]![1]?.headers).not.toHaveProperty("if-match");
  });

  it("parses previews, maps errors and survives network failures", async () => {
    const ok = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, preview()));
    expect((await loadPreview(TICKET, suggestion.id, ok)).state).toBe("ok");
    const odd = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(200, { nope: true }));
    expect(await loadPreview(TICKET, suggestion.id, odd)).toEqual({ state: "failed", status: 200, code: "unexpected_payload" });
    const closed = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(409, { error: { code: "ticket_closed", message: "x" } }));
    expect(await requestTriage(TICKET, CSRF, closed)).toEqual({ state: "failed", status: 409, code: "ticket_closed" });
    const expired = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(401, {}));
    expect(await requestTriage(TICKET, CSRF, expired)).toEqual({ state: "unauthenticated" });
    const down = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed"));
    expect(await requestTriage(TICKET, CSRF, down)).toEqual({ state: "failed", status: 0, code: "network_error" });
  });
});
