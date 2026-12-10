import { TRIAGE_CATEGORIES, guessLanguage, type TriageCategory } from "@helpharbor/contracts";
import type { AiObjectRequest, AiObjectResult, AiProvider } from "./ai-provider";
import { mockDraft } from "./mock-draft";

export const MOCK_MODEL_ID = "mock-triage-1";

/** Keywords per category the mock looks for; it stands in for a model in CI and demos. */
const KEYWORDS: Readonly<Record<TriageCategory, readonly string[]>> = {
  billing: ["invoice", "charge", "charged", "payment", "refund", "price", "vat", "factura", "pago"],
  account_access: ["password", "login", "log in", "sign in", "2fa", "two-factor", "contraseña"],
  outage: ["down", "unreachable", "timeout", "not responding", "caída"],
  bug: ["error", "bug", "broken", "crash", "wrong", "fails", "exception"],
  how_to: ["how do i", "how can i", "where can i", "how to", "is it possible", "cómo"],
  feature_request: ["feature", "would be great", "please add", "suggestion", "wish", "roadmap"],
  security: ["suspicious", "phishing", "breach", "unauthorized"],
  cancellation: ["cancel", "unsubscribe", "downgrade", "close my account"],
};

/**
 * Deterministic stand-in for a model: scores categories by keywords in the
 * masked input, so the same ticket always gets the same suggestion and CI
 * needs no keys or network. Output goes through the same validation as a
 * real model's.
 */
export class MockAiProvider implements AiProvider {
  readonly name = "mock" as const;
  readonly modelId = MOCK_MODEL_ID;

  async generateObject(request: AiObjectRequest): Promise<AiObjectResult> {
    if (request.task === "reply_draft") return this.result(request, mockDraft(request.input));
    const text = request.input.toLowerCase();
    let best: { category: TriageCategory; hits: string[] } = { category: "how_to", hits: [] };
    for (const category of Object.keys(TRIAGE_CATEGORIES) as TriageCategory[]) {
      const hits = KEYWORDS[category].filter((word) => text.includes(word));
      if (hits.length > best.hits.length) best = { category, hits };
    }
    const confidence = best.hits.length === 0 ? 0.3 : Math.min(0.9, 0.5 + 0.1 * best.hits.length);
    const raw = {
      categoryId: best.category,
      priority: best.category === "bug" ? "normal" : best.category === "feature_request" ? "low" : "normal",
      language: guessLanguage(text),
      confidence,
      reasons:
        best.hits.length === 0
          ? ["No clear signal; defaulted to a how-to question"]
          : [`Mentions ${best.hits.slice(0, 3).map((hit) => `"${hit}"`).join(", ")}`],
    };
    return this.result(request, raw);
  }

  private result(request: AiObjectRequest, raw: unknown): AiObjectResult {
    return {
      raw,
      provider: this.name,
      modelId: this.modelId,
      inputTokens: Math.ceil((request.system.length + request.input.length) / 4),
      outputTokens: Math.ceil(JSON.stringify(raw).length / 4),
      latencyMs: 0,
    };
  }
}
