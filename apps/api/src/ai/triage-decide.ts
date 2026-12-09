import { TRIAGE_PROMPT_VERSION, guessLanguage, matchTriageRules, parseTriageOutput, type TriageFailureCode } from "@helpharbor/contracts";
import type { TriageModelRunDoc, TriageSuggestionDoc } from "../database/documents";
import { type AiCallMetadata, type AiProvider, AiProviderError } from "./ai-provider";
import { TRIAGE_SYSTEM_PROMPT } from "./triage-prompt";

/** The part of a suggestion the triage decision fills in. */
export type TriageOutcome = Pick<
  TriageSuggestionDoc,
  "status" | "source" | "ruleId" | "categoryId" | "priority" | "language" | "confidence" | "reasons" | "failureCode" | "model"
>;

function modelRun(call: AiCallMetadata): TriageModelRunDoc {
  return {
    provider: call.provider,
    modelId: call.modelId,
    promptVersion: TRIAGE_PROMPT_VERSION,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    latencyMs: call.latencyMs,
  };
}

function failed(code: TriageFailureCode, model: TriageModelRunDoc | null): TriageOutcome {
  return {
    status: "failed",
    source: null,
    ruleId: null,
    categoryId: null,
    priority: null,
    language: null,
    confidence: null,
    reasons: [],
    failureCode: code,
    model,
  };
}

/**
 * Rule-first triage of one prepared input (`triageInput`): the first keyword
 * rule decides; otherwise the provider answers and its output must pass
 * `parseTriageOutput`. Provider errors become `failed` outcomes; anything else
 * thrown is a bug and propagates. No database access, so the job and the
 * offline evaluation run exactly the same decision.
 */
export async function decideTriage(
  input: string,
  provider: AiProvider | null,
  timeoutMs: number,
  onProviderError: (error: AiProviderError) => void = () => {},
): Promise<TriageOutcome> {
  const rule = matchTriageRules(input);
  if (rule) {
    return {
      status: "pending",
      source: "rules",
      ruleId: rule.ruleId,
      categoryId: rule.category,
      priority: rule.priority,
      language: guessLanguage(input),
      confidence: 1,
      reasons: [rule.reason],
      failureCode: null,
      model: null,
    };
  }
  if (!provider) return failed("ai_disabled", null);

  let result;
  try {
    result = await provider.generateObject({
      task: "triage",
      promptVersion: TRIAGE_PROMPT_VERSION,
      system: TRIAGE_SYSTEM_PROMPT,
      input,
      timeoutMs,
    });
  } catch (error) {
    if (!(error instanceof AiProviderError)) throw error;
    onProviderError(error);
    return failed(
      error.code,
      modelRun({ provider: provider.name, modelId: provider.modelId, inputTokens: null, outputTokens: null, latencyMs: error.latencyMs }),
    );
  }
  const parsed = parseTriageOutput(result.raw);
  if (!parsed.ok) return failed(parsed.code, modelRun(result));
  const { output } = parsed;
  return {
    status: "pending",
    source: "model",
    ruleId: null,
    categoryId: output.categoryId,
    priority: output.priority,
    language: output.language,
    confidence: output.confidence,
    reasons: output.reasons,
    failureCode: null,
    model: modelRun(result),
  };
}
