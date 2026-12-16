import type { AiProviderName } from "@helpharbor/contracts";
import { type AiObjectRequest, type AiObjectResult, type AiProvider, AiProviderError } from "./ai-provider";
import { outgoingTraceparent } from "../logging/request-context";

export interface OpenAiCompatibleOptions {
  name: Extract<AiProviderName, "hosted" | "local">;
  /** Up to and including `/v1`, e.g. `http://127.0.0.1:11434/v1`. */
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

interface ChatCompletion {
  choices?: { message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
}

const count = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);

/**
 * Adapter for any server speaking the OpenAI chat-completions API: a hosted
 * provider (`hosted`, with an API key) or a model server on the same network
 * (`local`). Asks for a JSON object at temperature 0 and returns it parsed but
 * unvalidated. Errors carry the HTTP status or cause, never the request body.
 */
export class OpenAiCompatibleProvider implements AiProvider {
  readonly name: OpenAiCompatibleOptions["name"];
  readonly modelId: string;
  private readonly endpoint: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly options: OpenAiCompatibleOptions) {
    this.name = options.name;
    this.modelId = options.model;
    this.endpoint = new URL(`${options.baseUrl.replace(/\/+$/, "")}/chat/completions`);
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async generateObject(request: AiObjectRequest): Promise<AiObjectResult> {
    const started = this.now();
    const elapsed = () => Math.max(0, Math.round(this.now() - started));
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...traceHeader(),
        },
        body: JSON.stringify({
          model: this.modelId,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: request.system },
            { role: "user", content: request.input },
          ],
        }),
        signal: AbortSignal.timeout(request.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new AiProviderError(
        timedOut ? "timeout" : "model_unavailable",
        timedOut ? `no answer within ${request.timeoutMs} ms` : `request failed (${error instanceof Error ? error.name : "unknown"})`,
        elapsed(),
      );
    }
    if (!response.ok) {
      throw new AiProviderError("model_unavailable", `provider answered HTTP ${response.status}`, elapsed());
    }

    let body: ChatCompletion;
    try {
      body = (await response.json()) as ChatCompletion;
    } catch {
      throw new AiProviderError("invalid_output", "provider response is not JSON", elapsed());
    }
    const content = body.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new AiProviderError("invalid_output", "no message content", elapsed());
    let raw: unknown;
    try {
      raw = JSON.parse(content);
    } catch {
      throw new AiProviderError("invalid_output", "message content is not a JSON object", elapsed());
    }
    return {
      raw,
      provider: this.name,
      modelId: this.modelId,
      inputTokens: count(body.usage?.prompt_tokens),
      outputTokens: count(body.usage?.completion_tokens),
      latencyMs: elapsed(),
    };
  }
}

/** Passes the current trace on, so the provider's own tracing joins it. */
function traceHeader(): Record<string, string> {
  const traceparent = outgoingTraceparent();
  return traceparent ? { traceparent } : {};
}
