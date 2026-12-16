import { searchTerms } from "@helpharbor/contracts";
import { AiProviderError } from "../ai/ai-provider";
import type { AppConfig } from "../config/env";
import { outgoingTraceparent } from "../logging/request-context";

/**
 * Turns text into vectors for knowledge-base retrieval. `modelId` names the
 * model and its dimensions; every stored embedding records it, and retrieval
 * only compares vectors of the same model, so changing the model makes the
 * embedder redo the chunks instead of mixing vector spaces.
 */
export interface EmbeddingProvider {
  readonly modelId: string;
  embed(texts: readonly string[], timeoutMs: number): Promise<number[][]>;
}

export const EMBEDDING_PROVIDER = Symbol("EMBEDDING_PROVIDER");

export const MOCK_EMBEDDING_DIMENSIONS = 256;
export const MOCK_EMBEDDING_MODEL = `mock-hash-embed-1@${MOCK_EMBEDDING_DIMENSIONS}`;

function fnv1a(text: string, seed: number): number {
  let hash = 0x811c9dc5 ^ seed;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function normalize(vector: number[]): number[] {
  const length = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return length === 0 ? vector : vector.map((v) => v / length);
}

/**
 * Deterministic stand-in for an embedding model: feature hashing of the
 * search terms (and adjacent term pairs) into 256 signed buckets, then unit
 * length. Texts sharing words get similar vectors; CI needs no network.
 */
export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly modelId = MOCK_EMBEDDING_MODEL;

  async embed(texts: readonly string[]): Promise<number[][]> {
    return texts.map((text) => {
      const vector = new Array<number>(MOCK_EMBEDDING_DIMENSIONS).fill(0);
      const terms = searchTerms(text);
      const features = [...terms, ...terms.slice(1).map((term, i) => `${terms[i]} ${term}`)];
      for (const [i, feature] of features.entries()) {
        const bucket = fnv1a(feature, 0) % MOCK_EMBEDDING_DIMENSIONS;
        const sign = fnv1a(feature, 1) & 1 ? 1 : -1;
        vector[bucket]! += sign * (i < terms.length ? 1 : 0.5);
      }
      return normalize(vector);
    });
  }
}

interface EmbeddingResponse {
  data?: { index?: unknown; embedding?: unknown }[];
}

/** `/embeddings` of an OpenAI-compatible API. Errors name the status or cause, never the text. */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  private readonly endpoint: URL;

  constructor(
    private readonly options: { baseUrl: string; model: string; apiKey?: string; fetchImpl?: typeof fetch },
  ) {
    this.modelId = options.model;
    this.endpoint = new URL(`${options.baseUrl.replace(/\/+$/, "")}/embeddings`);
  }

  async embed(texts: readonly string[], timeoutMs: number): Promise<number[][]> {
    const started = Date.now();
    const elapsed = () => Date.now() - started;
    let response: Response;
    try {
      response = await (this.options.fetchImpl ?? fetch)(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(this.options.apiKey ? { authorization: `Bearer ${this.options.apiKey}` } : {}),
          ...traceHeader(),
        },
        body: JSON.stringify({ model: this.modelId, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
      throw new AiProviderError(timedOut ? "timeout" : "model_unavailable", timedOut ? `no answer within ${timeoutMs} ms` : "request failed", elapsed());
    }
    if (!response.ok) throw new AiProviderError("model_unavailable", `embeddings answered HTTP ${response.status}`, elapsed());
    const body = (await response.json().catch(() => null)) as EmbeddingResponse | null;
    const rows = body?.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) throw new AiProviderError("invalid_output", "wrong number of embeddings", elapsed());
    const vectors = new Array<number[]>(texts.length);
    for (const [position, row] of rows.entries()) {
      const index = typeof row.index === "number" ? row.index : position;
      const embedding = row.embedding;
      if (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every((v) => typeof v === "number" && Number.isFinite(v))) {
        throw new AiProviderError("invalid_output", "embedding is not a list of numbers", elapsed());
      }
      vectors[index] = normalize(embedding as number[]);
    }
    if (vectors.some((v) => v === undefined)) throw new AiProviderError("invalid_output", "embedding indexes do not match", elapsed());
    const dimensions = vectors[0]!.length;
    if (vectors.some((v) => v.length !== dimensions)) throw new AiProviderError("invalid_output", "embeddings differ in length", elapsed());
    return vectors;
  }
}

/** Mock with `AI_PROVIDER=mock`; the OpenAI-compatible endpoint when an embedding model is configured; otherwise none (text retrieval only). */
export function createEmbeddingProvider(config: AppConfig): EmbeddingProvider | null {
  if (config.AI_PROVIDER === "mock") return new MockEmbeddingProvider();
  if ((config.AI_PROVIDER === "hosted" || config.AI_PROVIDER === "local") && config.AI_EMBEDDING_MODEL) {
    return new OpenAiCompatibleEmbeddingProvider({
      baseUrl: config.AI_BASE_URL!,
      model: config.AI_EMBEDDING_MODEL,
      ...(config.AI_API_KEY ? { apiKey: config.AI_API_KEY } : {}),
    });
  }
  return null;
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i]! * b[i]!;
  return dot;
}

/** Passes the current trace on, so the provider's own tracing joins it. */
function traceHeader(): Record<string, string> {
  const traceparent = outgoingTraceparent();
  return traceparent ? { traceparent } : {};
}
