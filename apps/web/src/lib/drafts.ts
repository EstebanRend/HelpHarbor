import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  ReplyDraftListResponseSchema,
  ReplyDraftSchema,
  type DraftCitation,
  type DraftFailureCode,
  type ReplyDraft,
  type ReplyDraftListResponse,
} from "@helpharbor/contracts";

export type DraftCall<T> = { state: "ok"; data: T } | { state: "unauthenticated" } | { state: "failed"; status: number; code: string };

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function call<T>(path: string, init: RequestInit, schema: Parser<T>, fetchImpl: typeof fetch): Promise<DraftCall<T>> {
  let response: Response;
  try {
    response = await fetchImpl(path, { credentials: "same-origin", cache: "no-store", ...init });
  } catch {
    return { state: "failed", status: 0, code: "network_error" };
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) {
    const parsed = schema.safeParse(json);
    return parsed.success ? { state: "ok", data: parsed.data } : { state: "failed", status: response.status, code: "unexpected_payload" };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  return { state: "failed", status: response.status, code: ErrorEnvelopeSchema.safeParse(json).data?.error.code ?? "request_failed" };
}

const base = (ticketId: string) => `/api/v1/tickets/${encodeURIComponent(ticketId)}/ai/drafts`;

export function loadDrafts(ticketId: string, fetchImpl: typeof fetch = fetch): Promise<DraftCall<ReplyDraftListResponse>> {
  return call(base(ticketId), { headers: { accept: "application/json" } }, ReplyDraftListResponseSchema, fetchImpl);
}

export function requestDraft(ticketId: string, csrfToken: string, fetchImpl: typeof fetch = fetch): Promise<DraftCall<ReplyDraft>> {
  return call(base(ticketId), { method: "POST", headers: { accept: "application/json", [CSRF_HEADER_NAME]: csrfToken } }, ReplyDraftSchema, fetchImpl);
}

export const DRAFT_FAILURE_MESSAGES: Readonly<Record<DraftFailureCode, string>> = {
  model_unavailable: "The AI service could not be reached. Try again in a few minutes, or write the reply yourself.",
  timeout: "The AI service took too long to answer. Try again, or write the reply yourself.",
  invalid_output: "The AI answer was not in the expected format, so it was discarded.",
  invalid_citation: "The AI draft cited sources it was not given (or none at all), so it was discarded.",
  ai_disabled: "AI drafts are switched off for this workspace.",
};

export function draftErrorMessage(code: string): string {
  switch (code) {
    case "ticket_closed":
      return "This ticket is closed; there is nothing to reply to.";
    case "network_error":
      return "The API could not be reached. Check your connection and try again.";
    case "forbidden":
      return "Your role can't request drafts.";
    case "not_found":
      return "This ticket no longer exists. Reload the page.";
    default:
      return "Something went wrong. Try again.";
  }
}

export type DraftSegment = { kind: "text"; text: string } | { kind: "citation"; marker: number; citation: DraftCitation | null };

/** The draft body split around its `[n]` markers, each marker paired with its citation. */
export function draftSegments(draft: Pick<ReplyDraft, "body" | "citations">): DraftSegment[] {
  const body = draft.body ?? "";
  const byMarker = new Map(draft.citations.map((c) => [c.marker, c]));
  const segments: DraftSegment[] = [];
  let at = 0;
  for (const match of body.matchAll(/\[(\d{1,3})\]/g)) {
    if (match.index > at) segments.push({ kind: "text", text: body.slice(at, match.index) });
    const marker = Number(match[1]);
    segments.push({ kind: "citation", marker, citation: byMarker.get(marker) ?? null });
    at = match.index + match[0].length;
  }
  if (at < body.length) segments.push({ kind: "text", text: body.slice(at) });
  return segments;
}

/**
 * The text that goes into the composer: markers removed (the customer
 * doesn't see the sources) and the spaces they leave tidied up.
 */
export function draftForComposer(body: string): string {
  return body
    .replace(/\s*\[\d{1,3}\]/g, "")
    .replace(/[ \t]+([.,;:!?])/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/** Adds the draft to what the agent already wrote, below it. */
export function insertDraft(current: string, draftText: string): string {
  return current.trim() === "" ? draftText : `${current.replace(/\s+$/, "")}\n\n${draftText}`;
}
