import { z } from "zod";
import { ObjectIdSchema } from "./common";
import { SlaTargetNameSchema, TicketDetailSchema, TicketPrioritySchema, TicketSlaSchema, type TicketPriority } from "./tickets";

/**
 * Triage categories a suggestion may name. Model output naming anything else
 * is refused (`unknown_category`), however confident it is.
 */
export const TRIAGE_CATEGORIES = {
  billing: "Invoices, charges, refunds and payment methods",
  account_access: "Signing in, passwords, two-factor and locked accounts",
  outage: "The service or part of it is down or unreachable",
  bug: "Something works incorrectly or shows an error",
  how_to: "Questions about how to use a feature",
  feature_request: "Asking for something the product does not do yet",
  security: "Suspected compromise, phishing or unauthorised access",
  cancellation: "Cancelling, downgrading or closing an account",
} as const;
export type TriageCategory = keyof typeof TRIAGE_CATEGORIES;
export const TRIAGE_CATEGORY_IDS = Object.keys(TRIAGE_CATEGORIES) as [TriageCategory, ...TriageCategory[]];
export const TriageCategorySchema = z.enum(TRIAGE_CATEGORY_IDS);

export function isTriageCategory(value: string): value is TriageCategory {
  return Object.hasOwn(TRIAGE_CATEGORIES, value);
}

/** ISO 639-1 code, or `und` when the language could not be told. */
export const TriageLanguageSchema = z.string().regex(/^(?:[a-z]{2}|und)$/, "ISO 639-1 code or 'und'");

/** Version of the system prompt and output contract sent to models; stored with every suggestion. */
export const TRIAGE_PROMPT_VERSION = "triage.v1";
export const TRIAGE_REASON_MAX = 200;

/**
 * What a model must return, checked before anything is stored. `categoryId`
 * is a free string here so an unknown category can be told apart from broken
 * output; `parseTriageOutput` checks it against the allowlist.
 */
export const TriageModelOutputSchema = z.strictObject({
  categoryId: z.string().min(1).max(60),
  priority: TicketPrioritySchema,
  language: TriageLanguageSchema,
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string().trim().min(1).max(TRIAGE_REASON_MAX)).min(1).max(3),
});
export type TriageModelOutput = z.infer<typeof TriageModelOutputSchema>;

export type ParsedTriageOutput =
  | { ok: true; output: TriageModelOutput & { categoryId: TriageCategory } }
  | { ok: false; code: "invalid_output" | "unknown_category" };

export function parseTriageOutput(raw: unknown): ParsedTriageOutput {
  const parsed = TriageModelOutputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "invalid_output" };
  const { categoryId } = parsed.data;
  if (!isTriageCategory(categoryId)) return { ok: false, code: "unknown_category" };
  return { ok: true, output: { ...parsed.data, categoryId } };
}

/**
 * Deterministic keyword rules, tried before any model. The first matching
 * rule decides category and priority; the model only sees tickets no rule
 * matched. Patterns run on the masked, lower-cased text.
 */
export interface TriageRule {
  id: string;
  category: TriageCategory;
  priority: TicketPriority;
  patterns: readonly RegExp[];
  reason: string;
}

export const TRIAGE_RULES: readonly TriageRule[] = [
  {
    id: "TRIAGE-SEC-01",
    category: "security",
    priority: "urgent",
    patterns: [/\bhacked\b/, /\bphishing\b/, /\bunauthori[sz]ed (?:access|login|sign[- ]?in)/, /\bdata breach\b/, /\bcompromised\b/],
    reason: "Mentions a possible account compromise",
  },
  {
    id: "TRIAGE-URGENT-01",
    category: "outage",
    priority: "urgent",
    patterns: [/\boutage\b/, /\bis (?:completely )?down\b/, /\bservice unavailable\b/, /\b50[234] (?:error|bad gateway|gateway)/, /\bnot loading at all\b/],
    reason: "Describes the service being down",
  },
  {
    id: "TRIAGE-URGENT-02",
    category: "account_access",
    priority: "high",
    patterns: [/\b(?:cannot|can't|can not|unable to) (?:log|sign) ?in\b/, /\blocked out\b/, /\bpassword reset (?:link )?(?:is )?not (?:working|arriving)/],
    reason: "The customer cannot sign in",
  },
  {
    id: "TRIAGE-CANCEL-01",
    category: "cancellation",
    priority: "normal",
    patterns: [/\bcancel (?:my|our|the) (?:subscription|plan|account)\b/, /\bclose (?:my|our) account\b/, /\bdowngrade\b/],
    reason: "Asks to cancel or downgrade",
  },
  {
    id: "TRIAGE-BILL-01",
    category: "billing",
    priority: "normal",
    patterns: [/\binvoice\b/, /\brefund\b/, /\bcharged twice\b/, /\bdouble[- ]charged\b/, /\breceipt\b/, /\bbilling\b/],
    reason: "Mentions invoices, charges or refunds",
  },
];

export interface TriageRuleMatch {
  ruleId: string;
  category: TriageCategory;
  priority: TicketPriority;
  reason: string;
}

/** The first rule whose pattern occurs in the subject or body, or null. */
export function matchTriageRules(maskedText: string, rules: readonly TriageRule[] = TRIAGE_RULES): TriageRuleMatch | null {
  const text = maskedText.toLowerCase();
  for (const rule of rules) {
    if (rule.patterns.some((pattern) => pattern.test(text))) {
      return { ruleId: rule.id, category: rule.category, priority: rule.priority, reason: rule.reason };
    }
  }
  return null;
}

const LANGUAGE_MARKERS: Readonly<Record<string, readonly string[]>> = {
  en: ["the", "and", "is", "my", "you", "please", "with", "not", "can", "have"],
  es: ["el", "la", "que", "de", "y", "mi", "por", "favor", "no", "puedo", "con", "una"],
  pt: ["o", "a", "que", "de", "e", "meu", "minha", "por", "favor", "não", "consigo", "uma", "com"],
  fr: ["le", "la", "je", "de", "et", "mon", "ma", "pas", "est", "vous", "merci", "une", "avec"],
  de: ["der", "die", "das", "und", "ich", "nicht", "mein", "ist", "bitte", "mit", "eine", "kann"],
};

/**
 * Rough language guess from common words: the language with most marker
 * words wins if it has at least 3 and leads by 2; otherwise `und`. Good
 * enough for routing, and never sent anywhere.
 */
export function guessLanguage(text: string): string {
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  const scores = Object.entries(LANGUAGE_MARKERS)
    .map(([code, markers]) => ({ code, score: words.filter((word) => markers.includes(word)).length }))
    .sort((a, b) => b.score - a.score);
  const [best, second] = scores;
  if (!best || best.score < 3 || best.score - (second?.score ?? 0) < 2) return "und";
  return best.code;
}

export const TRIAGE_SUGGESTION_STATUSES = ["queued", "pending", "accepted", "rejected", "superseded", "failed"] as const;
export const TriageSuggestionStatusSchema = z.enum(TRIAGE_SUGGESTION_STATUSES);
export type TriageSuggestionStatus = z.infer<typeof TriageSuggestionStatusSchema>;

/**
 * Why a suggestion failed. `job_failed` means the background job itself broke
 * (not the model) and used up its attempts; it sits in the dead-letter list
 * until a lead or admin retries it.
 */
export const TRIAGE_FAILURE_CODES = ["model_unavailable", "timeout", "invalid_output", "unknown_category", "ai_disabled", "job_failed"] as const;
export const TriageFailureCodeSchema = z.enum(TRIAGE_FAILURE_CODES);
export type TriageFailureCode = z.infer<typeof TriageFailureCodeSchema>;

export const TRIAGE_DECISION_REASON_MAX = 200;

/** Who decided a suggestion and how; null while it is queued, pending, superseded or failed. */
export const TriageDecisionRecordSchema = z.object({
  decision: z.enum(["accept", "reject"]),
  decidedBy: ObjectIdSchema,
  decidedAt: z.iso.datetime(),
  /** Optional note on a rejection; always null on an acceptance. */
  reason: z.string().nullable(),
  /** True when accepting changed the ticket's priority; false when it already had that priority. */
  appliedPriority: z.boolean(),
});
export type TriageDecisionRecord = z.infer<typeof TriageDecisionRecordSchema>;

export const AiProviderNameSchema = z.enum(["mock", "hosted", "local"]);
export type AiProviderName = z.infer<typeof AiProviderNameSchema>;

/**
 * A stored triage suggestion. It never changes the ticket by itself: an
 * agent accepts or rejects it, and only accepting applies the values.
 */
export const TriageSuggestionSchema = z.object({
  id: ObjectIdSchema,
  ticketId: ObjectIdSchema,
  jobId: z.string().min(1),
  status: TriageSuggestionStatusSchema,
  /** `rules` when a keyword rule decided; `model` when the AI provider did. Null while queued or after a failure. */
  source: z.enum(["rules", "model"]).nullable(),
  ruleId: z.string().nullable(),
  categoryId: TriageCategorySchema.nullable(),
  priority: TicketPrioritySchema.nullable(),
  language: TriageLanguageSchema.nullable(),
  confidence: z.number().min(0).max(1).nullable(),
  reasons: z.array(z.string()),
  failureCode: TriageFailureCodeSchema.nullable(),
  model: z
    .object({
      provider: AiProviderNameSchema,
      modelId: z.string(),
      promptVersion: z.string(),
      inputTokens: z.number().int().min(0).nullable(),
      outputTokens: z.number().int().min(0).nullable(),
      latencyMs: z.number().int().min(0),
    })
    .nullable(),
  /** Ticket version the job read; null while queued. */
  ticketVersion: z.number().int().positive().nullable(),
  decision: TriageDecisionRecordSchema.nullable(),
  requestedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
});
export type TriageSuggestion = z.infer<typeof TriageSuggestionSchema>;

/** Response of `POST /api/v1/tickets/{id}/ai/triage` (202 when queued, 200 when one was already queued). */
export const TriageRequestResultSchema = z.object({ jobId: z.string().min(1), suggestion: TriageSuggestionSchema });
export type TriageRequestResult = z.infer<typeof TriageRequestResultSchema>;

/** Response of `GET /api/v1/tickets/{id}/ai/triage`, newest first (at most 20). */
export const TriageSuggestionListResponseSchema = z.object({ suggestions: z.array(TriageSuggestionSchema) });
export type TriageSuggestionListResponse = z.infer<typeof TriageSuggestionListResponseSchema>;

/**
 * Body of `POST /api/v1/tickets/{id}/ai/triage/{suggestionId}/decision`.
 * Accepting needs the ticket's `If-Match` and applies the suggested priority;
 * rejecting changes nothing on the ticket.
 */
export const TriageDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ decision: z.literal("accept") }),
  z.strictObject({
    decision: z.literal("reject"),
    reason: z.string().trim().max(TRIAGE_DECISION_REASON_MAX).optional(),
  }),
]);
export type TriageDecision = z.infer<typeof TriageDecisionSchema>;

/** Response of a decision: the decided suggestion and the ticket as it is now. */
export const TriageDecisionResultSchema = z.object({ suggestion: TriageSuggestionSchema, ticket: TicketDetailSchema });
export type TriageDecisionResult = z.infer<typeof TriageDecisionResultSchema>;

/**
 * Response of `GET /api/v1/tickets/{id}/ai/triage/{suggestionId}/preview`:
 * what accepting would do, computed now and written nowhere.
 */
export const TriagePreviewSchema = z.object({
  suggestion: TriageSuggestionSchema,
  ticket: z.object({ id: ObjectIdSchema, version: z.number().int().positive(), priority: TicketPrioritySchema }),
  /** True when the ticket changed after the job read it. */
  ticketChanged: z.boolean(),
  /** True when accepting would change the priority. */
  priorityChange: z.boolean(),
  sla: z
    .object({
      current: TicketSlaSchema,
      /** The terms after accepting: the suggested priority's current policy, business time used so far kept. */
      suggested: TicketSlaSchema,
      /** Targets that would already be missed under the new terms; accepting records them as breached at once. */
      breachesNow: z.array(SlaTargetNameSchema),
    })
    .nullable(),
});
export type TriagePreview = z.infer<typeof TriagePreviewSchema>;
