import {
  TRIAGE_CATEGORY_IDS,
  TRIAGE_PROMPT_VERSION,
  TicketPrioritySchema,
  TriageCategorySchema,
  TriageLanguageSchema,
  type TriageCategory,
} from "@helpharbor/contracts";
import { z } from "zod";
import type { AiProvider } from "./ai-provider";
import { decideTriage } from "./triage-decide";
import { triageInput } from "./triage-prompt";

/** A synthetic ticket with the answer a person gave it. */
export const LabelledTicketSchema = z.strictObject({
  id: z.string().regex(/^T\d{3}$/),
  subject: z.string().min(1),
  body: z.string().min(1),
  label: z.strictObject({ category: TriageCategorySchema, priority: TicketPrioritySchema, language: TriageLanguageSchema }),
});
export type LabelledTicket = z.infer<typeof LabelledTicketSchema>;

export const LabelledSetSchema = z.strictObject({
  description: z.string(),
  labelVersion: z.number().int().positive(),
  cases: z.array(LabelledTicketSchema).min(1),
});

export interface CategoryMetrics {
  /** Tickets labelled with the category. */
  support: number;
  /** Tickets the pipeline put in the category. */
  predicted: number;
  correct: number;
  /** correct / predicted, or null when nothing was predicted. */
  precision: number | null;
  /** correct / support. */
  recall: number;
}

export interface TriageMetrics {
  total: number;
  /** How the pipeline decided: by a keyword rule, by the provider, or not at all (failure). */
  decided: { rules: number; model: number; failed: number };
  category: { correct: number; accuracy: number };
  priority: { correct: number; accuracy: number };
  language: { correct: number; accuracy: number };
  /** Category accuracy within each source (rules / model). */
  bySource: { rules: { correct: number; precision: number | null }; model: { correct: number; precision: number | null } };
  perCategory: Record<TriageCategory, CategoryMetrics>;
  /** Category mistakes, in case order: expected, then what the pipeline said (or the failure code). */
  categoryMistakes: { id: string; expected: TriageCategory; got: string; source: "rules" | "model" | "failed" }[];
}

export interface TriageBaseline {
  promptVersion: string;
  provider: string;
  modelId: string;
  labelVersion: number;
  metrics: TriageMetrics;
}

const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : Math.round((part / whole) * 1000) / 1000);
const rate = (part: number, whole: number): number => ratio(part, whole) ?? 0;

/**
 * Runs every labelled ticket through the same decision the triage job makes
 * (masking, rules, then the provider) and compares it with the label. Only
 * the provider is variable, so a baseline taken with the mock can be
 * re-taken with a hosted or local model.
 */
export async function evaluateTriage(cases: readonly LabelledTicket[], provider: AiProvider | null, timeoutMs: number): Promise<TriageMetrics> {
  const decided = { rules: 0, model: 0, failed: 0 };
  let categoryCorrect = 0;
  let priorityCorrect = 0;
  let languageCorrect = 0;
  const sourceCorrect = { rules: 0, model: 0 };
  const perCategory = Object.fromEntries(
    TRIAGE_CATEGORY_IDS.map((id) => [id, { support: 0, predicted: 0, correct: 0, precision: null, recall: 0 }]),
  ) as Record<TriageCategory, CategoryMetrics>;
  const categoryMistakes: TriageMetrics["categoryMistakes"] = [];

  for (const ticket of cases) {
    const outcome = await decideTriage(triageInput(ticket.subject, ticket.body), provider, timeoutMs);
    const expected = ticket.label;
    perCategory[expected.category].support += 1;
    const source = outcome.source ?? "failed";
    decided[source] += 1;
    if (outcome.categoryId) perCategory[outcome.categoryId].predicted += 1;
    if (outcome.categoryId === expected.category) {
      categoryCorrect += 1;
      perCategory[expected.category].correct += 1;
      if (outcome.source) sourceCorrect[outcome.source] += 1;
    } else {
      categoryMistakes.push({ id: ticket.id, expected: expected.category, got: outcome.categoryId ?? outcome.failureCode ?? "none", source });
    }
    if (outcome.priority === expected.priority) priorityCorrect += 1;
    if (outcome.language === expected.language) languageCorrect += 1;
  }

  for (const metrics of Object.values(perCategory)) {
    metrics.precision = ratio(metrics.correct, metrics.predicted);
    metrics.recall = rate(metrics.correct, metrics.support);
  }
  const total = cases.length;
  return {
    total,
    decided,
    category: { correct: categoryCorrect, accuracy: rate(categoryCorrect, total) },
    priority: { correct: priorityCorrect, accuracy: rate(priorityCorrect, total) },
    language: { correct: languageCorrect, accuracy: rate(languageCorrect, total) },
    bySource: {
      rules: { correct: sourceCorrect.rules, precision: ratio(sourceCorrect.rules, decided.rules) },
      model: { correct: sourceCorrect.model, precision: ratio(sourceCorrect.model, decided.model) },
    },
    perCategory,
    categoryMistakes,
  };
}

export function baselineOf(labelVersion: number, provider: AiProvider, metrics: TriageMetrics): TriageBaseline {
  return { promptVersion: TRIAGE_PROMPT_VERSION, provider: provider.name, modelId: provider.modelId, labelVersion, metrics };
}

const pct = (value: number | null): string => (value === null ? "–" : `${(value * 100).toFixed(1)} %`);

/** The Markdown tables the triage doc shows between its baseline markers. */
export function renderBaselineTables(baseline: TriageBaseline): string {
  const m = baseline.metrics;
  const lines = [
    `Pipeline: rules, then \`${baseline.provider}\` / \`${baseline.modelId}\`, prompt \`${baseline.promptVersion}\`, labels v${baseline.labelVersion}, ${m.total} tickets.`,
    "",
    "| Measure | Correct | Rate |",
    "|---|---|---|",
    `| Category | ${m.category.correct} / ${m.total} | ${pct(m.category.accuracy)} |`,
    `| Priority | ${m.priority.correct} / ${m.total} | ${pct(m.priority.accuracy)} |`,
    `| Language | ${m.language.correct} / ${m.total} | ${pct(m.language.accuracy)} |`,
    `| Category, decided by rules | ${m.bySource.rules.correct} / ${m.decided.rules} | ${pct(m.bySource.rules.precision)} |`,
    `| Category, decided by the model | ${m.bySource.model.correct} / ${m.decided.model} | ${pct(m.bySource.model.precision)} |`,
    `| Failed (no suggestion) | ${m.decided.failed} / ${m.total} | ${pct(rate(m.decided.failed, m.total))} |`,
    "",
    "| Category | Labelled | Suggested | Correct | Precision | Recall |",
    "|---|---|---|---|---|---|",
    ...TRIAGE_CATEGORY_IDS.map((id) => {
      const c = m.perCategory[id];
      return `| \`${id}\` | ${c.support} | ${c.predicted} | ${c.correct} | ${pct(c.precision)} | ${pct(c.recall)} |`;
    }),
  ];
  return lines.join("\n");
}
