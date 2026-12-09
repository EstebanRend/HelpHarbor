import type { AiProviderName } from "@helpharbor/contracts";

/** Token use and latency of one provider call, stored with what it produced. */
export interface AiCallMetadata {
  provider: AiProviderName;
  modelId: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
}

export interface AiObjectRequest {
  /** Names the task in logs, e.g. `triage`. */
  task: string;
  promptVersion: string;
  /** Instructions from HelpHarbor; never contains customer text. */
  system: string;
  /** Untrusted data (masked ticket text, JSON); the model is told to treat it as data only. */
  input: string;
  timeoutMs: number;
}

/**
 * What every adapter returns: the parsed JSON exactly as the model wrote it.
 * Callers validate it with their own Zod schema; an adapter never trusts or
 * repairs model output.
 */
export interface AiObjectResult extends AiCallMetadata {
  raw: unknown;
}

export type AiFailureCode = "model_unavailable" | "timeout" | "invalid_output";

/** A provider call that produced nothing usable. Messages never include ticket text. */
export class AiProviderError extends Error {
  constructor(
    readonly code: AiFailureCode,
    message: string,
    readonly latencyMs: number,
  ) {
    super(message);
    this.name = "AiProviderError";
  }
}

/**
 * The only way HelpHarbor talks to a model. Adapters take plain text in and
 * give JSON back; there are no tools, so model output can never act on a
 * ticket by itself.
 */
export interface AiProvider {
  readonly name: AiProviderName;
  readonly modelId: string;
  generateObject(request: AiObjectRequest): Promise<AiObjectResult>;
}

export const AI_PROVIDER = Symbol("AI_PROVIDER");
