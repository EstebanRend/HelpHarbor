import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  TRIAGE_CATEGORIES,
  TriageDecisionResultSchema,
  TriagePreviewSchema,
  TriageRequestResultSchema,
  TriageSuggestionListResponseSchema,
  type SlaTarget,
  type SlaTargetName,
  type TriageCategory,
  type TriageDecision,
  type TriageDecisionResult,
  type TriageFailureCode,
  type TriagePreview,
  type TriageRequestResult,
  type TriageSuggestion,
  type TriageSuggestionListResponse,
} from "@helpharbor/contracts";
import { SLA_TARGET_LABELS } from "./sla";
import { ticketEtag } from "./ticket-commands";
import { formatDateTime } from "./tickets";

export const CATEGORY_LABELS: Readonly<Record<TriageCategory, string>> = {
  billing: "Billing",
  account_access: "Account access",
  outage: "Outage",
  bug: "Bug",
  how_to: "How-to",
  feature_request: "Feature request",
  security: "Security",
  cancellation: "Cancellation",
};

export function categoryDescription(category: TriageCategory): string {
  return TRIAGE_CATEGORIES[category];
}

/** What a failed suggestion means for the agent, without internals. */
export const FAILURE_MESSAGES: Readonly<Record<TriageFailureCode, string>> = {
  model_unavailable: "The AI service could not be reached. Try again in a few minutes.",
  timeout: "The AI service took too long to answer. Try again.",
  invalid_output: "The AI answer was not in the expected format, so it was discarded.",
  unknown_category: "The AI suggested a category HelpHarbor doesn't use, so it was discarded.",
  ai_disabled: "No rule matched and AI suggestions are switched off for this workspace.",
  job_failed: "The background job failed after several attempts. A lead or admin can retry it.",
};

const LANGUAGE_NAMES: Readonly<Record<string, string>> = {
  en: "English",
  es: "Spanish",
  pt: "Portuguese",
  fr: "French",
  de: "German",
};

export function languageLabel(code: string | null): string {
  if (code === null || code === "und") return "Language unclear";
  return LANGUAGE_NAMES[code] ?? code.toUpperCase();
}

/** Confidence in words first; the number is secondary. Rules are certain by construction. */
export function confidenceLabel(suggestion: Pick<TriageSuggestion, "confidence" | "source">): string {
  if (suggestion.source === "rules") return "Rule match";
  const value = suggestion.confidence;
  if (value === null) return "No confidence given";
  const percent = `${Math.round(value * 100)} %`;
  if (value >= 0.8) return `High confidence (${percent})`;
  if (value >= 0.5) return `Medium confidence (${percent})`;
  return `Low confidence (${percent})`;
}

export function sourceLabel(suggestion: Pick<TriageSuggestion, "source" | "ruleId" | "model">): string {
  if (suggestion.source === "rules") return `Keyword rule ${suggestion.ruleId ?? ""}`.trim();
  if (suggestion.source === "model" && suggestion.model) return `AI model ${suggestion.model.modelId} · prompt ${suggestion.model.promptVersion}`;
  return "AI model";
}

/** The suggestion the panel shows: the newest one, whatever its status. */
export function currentSuggestion(list: readonly TriageSuggestion[]): TriageSuggestion | null {
  return list[0] ?? null;
}

export interface SlaConsequenceRow {
  target: SlaTargetName;
  label: string;
  now: string;
  after: string;
  /** Shown when the new terms would be missed at once. */
  breachNow: boolean;
  changed: boolean;
}

function targetText(target: SlaTarget, timeZone: string): string {
  if (target.state === "stopped") return "Done (stopped)";
  if (target.state === "paused") return `Paused · ${target.targetMins} business min target`;
  if (target.dueAt === null) return `Already used up · ${target.targetMins} business min target`;
  return `Due ${formatDateTime(target.dueAt, timeZone)} · ${target.targetMins} business min target`;
}

/** One row per SLA target: as it is now and as it would be after accepting. Null when the ticket has no SLA. */
export function slaConsequence(preview: TriagePreview, timeZone: string): SlaConsequenceRow[] | null {
  const sla = preview.sla;
  if (!sla) return null;
  return (["firstResponse", "resolution"] as const).map((name) => {
    const now = targetText(sla.current[name], timeZone);
    const after = targetText(sla.suggested[name], timeZone);
    return {
      target: name,
      label: SLA_TARGET_LABELS[name],
      now,
      after,
      breachNow: sla.breachesNow.includes(name),
      changed: now !== after,
    };
  });
}

export type TriageCall<T> =
  | { state: "ok"; data: T }
  | { state: "conflict"; code: "version_conflict" | "suggestion_not_pending" }
  | { state: "unauthenticated" }
  | { state: "failed"; status: number; code: string };

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

async function call<T>(
  path: string,
  init: RequestInit,
  schema: Parser<T>,
  fetchImpl: typeof fetch,
): Promise<TriageCall<T>> {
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
  const code = ErrorEnvelopeSchema.safeParse(json).data?.error.code ?? "request_failed";
  if (response.status === 409 && (code === "version_conflict" || code === "suggestion_not_pending")) return { state: "conflict", code };
  return { state: "failed", status: response.status, code };
}

const base = (ticketId: string) => `/api/v1/tickets/${encodeURIComponent(ticketId)}/ai/triage`;

export function loadSuggestions(ticketId: string, fetchImpl: typeof fetch = fetch): Promise<TriageCall<TriageSuggestionListResponse>> {
  return call(base(ticketId), { headers: { accept: "application/json" } }, TriageSuggestionListResponseSchema, fetchImpl);
}

export function loadPreview(ticketId: string, suggestionId: string, fetchImpl: typeof fetch = fetch): Promise<TriageCall<TriagePreview>> {
  return call(
    `${base(ticketId)}/${encodeURIComponent(suggestionId)}/preview`,
    { headers: { accept: "application/json" } },
    TriagePreviewSchema,
    fetchImpl,
  );
}

export function requestTriage(ticketId: string, csrfToken: string, fetchImpl: typeof fetch = fetch): Promise<TriageCall<TriageRequestResult>> {
  return call(
    base(ticketId),
    { method: "POST", headers: { accept: "application/json", [CSRF_HEADER_NAME]: csrfToken } },
    TriageRequestResultSchema,
    fetchImpl,
  );
}

/** Accepting sends the ticket version the agent saw as `If-Match`; rejecting doesn't need it. */
export function decideSuggestion(
  ticketId: string,
  version: number,
  suggestionId: string,
  decision: TriageDecision,
  csrfToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TriageCall<TriageDecisionResult>> {
  const headers: Record<string, string> = {
    accept: "application/json",
    "content-type": "application/json",
    [CSRF_HEADER_NAME]: csrfToken,
  };
  if (decision.decision === "accept") headers["if-match"] = ticketEtag(ticketId, version);
  return call(
    `${base(ticketId)}/${encodeURIComponent(suggestionId)}/decision`,
    { method: "POST", headers, body: JSON.stringify(decision) },
    TriageDecisionResultSchema,
    fetchImpl,
  );
}

export function triageErrorMessage(code: string): string {
  switch (code) {
    case "ticket_closed":
      return "This ticket is closed; there is nothing to triage.";
    case "queue_unavailable":
      return "Suggestions can't be queued right now. Try again shortly.";
    case "network_error":
      return "The API could not be reached. Check your connection and try again.";
    case "forbidden":
      return "Your role can't do that.";
    case "not_found":
      return "This suggestion no longer exists. Reload the ticket.";
    default:
      return "Something went wrong. Try again.";
  }
}
