import { Inject, Injectable, Logger } from "@nestjs/common";
import { DRAFT_SOURCES_MAX, searchTerms } from "@helpharbor/contracts";
import type { Collection, Db, Document, ObjectId } from "mongodb";
import { AiProviderError } from "../ai/ai-provider";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import { Collections, type KbChunkDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { cosine, EMBEDDING_PROVIDER, type EmbeddingProvider } from "./embeddings";

/** Most query terms kept; long customer messages are cut, not searched word by word. */
export const QUERY_TERMS_MAX = 20;
/** Chunks the local mode ranks per workspace; the atlas mode has no such limit. */
export const LOCAL_CANDIDATES_MAX = 5_000;
/** Cosine similarity a chunk needs to count as relevant by meaning alone. */
export const VECTOR_MIN_SIMILARITY = 0.35;
/** Reciprocal-rank-fusion constant (the usual 60). */
export const RRF_K = 60;

export const KB_VECTOR_INDEX = "kb_chunks_vector";
export const KB_TEXT_INDEX = "kb_chunks_text";

export interface RetrievedChunk {
  chunk: KbChunkDoc;
  /** Fused score; only its order matters. */
  score: number;
  /** Distinct query terms the chunk contains. */
  matchedTerms: number;
  /** Cosine similarity with the query, when both have an embedding of the same model. */
  similarity: number | null;
}

export interface RetrievalResult {
  mode: "local" | "atlas";
  embeddingModel: string | null;
  queryTerms: string[];
  hits: RetrievedChunk[];
}

/**
 * Whether a chunk is about the question at all: it shares at least two query
 * terms (one when the query has only one or two), or its meaning is close
 * enough. Retrieval returns nothing rather than the "least bad" chunk, so a
 * question the KB doesn't cover gets no draft.
 */
export function isRelevant(matchedTerms: number, queryTermCount: number, similarity: number | null): boolean {
  if (matchedTerms >= Math.min(2, queryTermCount) && matchedTerms > 0) return true;
  return similarity !== null && similarity >= VECTOR_MIN_SIMILARITY;
}

function uniqueTerms(text: string): string[] {
  return [...new Set(searchTerms(text))].slice(0, QUERY_TERMS_MAX);
}

/** BM25 text scores of `chunks` for `terms`, with document frequencies from the chunks themselves. */
export function bm25Scores(terms: readonly string[], chunks: readonly Pick<KbChunkDoc, "terms">[]): number[] {
  const k1 = 1.2;
  const b = 0.75;
  const n = chunks.length;
  const avg = n === 0 ? 0 : chunks.reduce((sum, c) => sum + c.terms.length, 0) / n;
  const df = new Map(terms.map((t) => [t, 0]));
  const counts = chunks.map((chunk) => {
    const tf = new Map<string, number>();
    for (const term of chunk.terms) if (df.has(term)) tf.set(term, (tf.get(term) ?? 0) + 1);
    for (const term of tf.keys()) df.set(term, df.get(term)! + 1);
    return tf;
  });
  return counts.map((tf, i) => {
    let score = 0;
    const length = chunks[i]!.terms.length;
    for (const [term, f] of tf) {
      const idf = Math.log(1 + (n - df.get(term)! + 0.5) / (df.get(term)! + 0.5));
      score += (idf * f * (k1 + 1)) / (f + k1 * (1 - b + (b * length) / (avg || 1)));
    }
    return score;
  });
}

/**
 * Fuses two rankings by reciprocal rank. `byText` and `byVector` hold
 * candidate keys best first; ties in the fused score fall back to the key so
 * the order is deterministic.
 */
export function fuseRankings(byText: readonly string[], byVector: readonly string[]): Map<string, number> {
  const fused = new Map<string, number>();
  for (const list of [byText, byVector]) {
    list.forEach((key, rank) => fused.set(key, (fused.get(key) ?? 0) + 1 / (RRF_K + rank + 1)));
  }
  return fused;
}

/** `$vectorSearch` over the workspace's published chunks of one embedding model. */
export function atlasVectorPipeline(tenantId: ObjectId, embeddingModel: string, queryVector: number[], limit: number): Document[] {
  return [
    {
      $vectorSearch: {
        index: KB_VECTOR_INDEX,
        path: "embedding",
        queryVector,
        numCandidates: limit * 10,
        limit,
        filter: { tenantId, status: "published", embeddingModel },
      },
    },
    { $set: { _vectorScore: { $meta: "vectorSearchScore" } } },
    { $project: { embedding: 0 } },
  ];
}

/** Atlas `$search` text query over title, heading and text, filtered to the workspace's published chunks. */
export function atlasTextPipeline(tenantId: ObjectId, query: string, limit: number): Document[] {
  return [
    {
      $search: {
        index: KB_TEXT_INDEX,
        compound: {
          must: [{ text: { query, path: ["title", "heading", "text"] } }],
          filter: [{ equals: { path: "tenantId", value: tenantId } }, { equals: { path: "status", value: "published" } }],
        },
      },
    },
    { $limit: limit },
    { $project: { embedding: 0 } },
  ];
}

/** Atlas Search index definitions `db:indexes` creates when `KB_RETRIEVAL=atlas`. */
export function kbSearchIndexDefinitions(dimensions: number): { name: string; type: "search" | "vectorSearch"; definition: Document }[] {
  return [
    {
      name: KB_VECTOR_INDEX,
      type: "vectorSearch",
      definition: {
        fields: [
          { type: "vector", path: "embedding", numDimensions: dimensions, similarity: "cosine" },
          { type: "filter", path: "tenantId" },
          { type: "filter", path: "status" },
          { type: "filter", path: "embeddingModel" },
        ],
      },
    },
    {
      name: KB_TEXT_INDEX,
      type: "search",
      definition: {
        mappings: {
          dynamic: false,
          fields: {
            tenantId: { type: "objectId" },
            status: { type: "token" },
            title: { type: "string" },
            heading: { type: "string" },
            text: { type: "string" },
          },
        },
      },
    },
  ];
}

/**
 * Hybrid retrieval over published knowledge-base chunks of one workspace:
 * a text ranking (BM25 over search terms, or Atlas `$search`) and a vector
 * ranking (cosine over embeddings of the current model, or `$vectorSearch`),
 * fused by reciprocal rank. Every query filters on `tenantId` and
 * `status: "published"`; vectors of another embedding model are never compared.
 */
@Injectable()
export class KbRetriever {
  private readonly logger = new Logger("KbRetriever");
  private readonly chunks: TenantScopedCollection<KbChunkDoc>;
  private readonly rawChunks: Collection<KbChunkDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EMBEDDING_PROVIDER) private readonly embeddings: EmbeddingProvider | null,
  ) {
    this.rawChunks = db.collection<KbChunkDoc>(Collections.kbChunks);
    this.chunks = new TenantScopedCollection(this.rawChunks);
  }

  async search(tenantId: ObjectId, query: string, limit = DRAFT_SOURCES_MAX): Promise<RetrievalResult> {
    const queryTerms = uniqueTerms(query);
    const mode = this.config.KB_RETRIEVAL;
    if (queryTerms.length === 0) return { mode, embeddingModel: null, queryTerms, hits: [] };
    const queryVector = await this.embedQuery(query);
    const embeddingModel = queryVector ? this.embeddings!.modelId : null;
    const candidates =
      mode === "atlas"
        ? await this.atlasCandidates(tenantId, query, queryVector, limit * 4)
        : await this.localCandidates(tenantId, queryTerms, queryVector);

    const termSet = new Set(queryTerms);
    const relevant = candidates
      // Defence in depth: never trust the query or a search index to have applied the workspace filter.
      .filter((c) => c.chunk.tenantId.equals(tenantId) && c.chunk.status === "published")
      .map(({ chunk, textScore, similarity }) => {
        const matchedTerms = new Set(chunk.terms.filter((t) => termSet.has(t))).size;
        return { chunk, textScore, similarity, matchedTerms };
      })
      .filter((c) => isRelevant(c.matchedTerms, queryTerms.length, c.similarity));
    const key = (c: { chunk: KbChunkDoc }) => c.chunk._id.toHexString();
    const byText = relevant.filter((c) => c.textScore > 0).sort((a, b) => b.textScore - a.textScore || key(a).localeCompare(key(b))).map(key);
    const byVector = relevant
      .filter((c) => c.similarity !== null)
      .sort((a, b) => b.similarity! - a.similarity! || key(a).localeCompare(key(b)))
      .map(key);
    const fused = fuseRankings(byText, byVector);
    const hits = relevant
      .map((c) => ({ chunk: c.chunk, score: fused.get(key(c)) ?? 0, matchedTerms: c.matchedTerms, similarity: c.similarity }))
      .sort((a, b) => b.score - a.score || key(a).localeCompare(key(b)))
      .slice(0, limit);
    return { mode, embeddingModel, queryTerms, hits };
  }

  private async embedQuery(query: string): Promise<number[] | null> {
    if (!this.embeddings) return null;
    try {
      const [vector] = await this.embeddings.embed([query], this.config.AI_TIMEOUT_MS);
      return vector ?? null;
    } catch (error) {
      if (!(error instanceof AiProviderError)) throw error;
      this.logger.warn(`query embedding failed (${error.code}); retrieving by text only`);
      return null;
    }
  }

  private async localCandidates(
    tenantId: ObjectId,
    queryTerms: readonly string[],
    queryVector: number[] | null,
  ): Promise<{ chunk: KbChunkDoc; textScore: number; similarity: number | null }[]> {
    const docs = await this.chunks
      .find({ tenantId, status: "published" }, { sort: { _id: 1 }, limit: LOCAL_CANDIDATES_MAX })
      .toArray();
    const scores = bm25Scores(queryTerms, docs);
    const model = this.embeddings?.modelId;
    return docs.map((chunk, i) => ({
      chunk,
      textScore: scores[i]!,
      similarity: queryVector && chunk.embedding && chunk.embeddingModel === model ? cosine(queryVector, chunk.embedding) : null,
    }));
  }

  private async atlasCandidates(
    tenantId: ObjectId,
    query: string,
    queryVector: number[] | null,
    limit: number,
  ): Promise<{ chunk: KbChunkDoc; textScore: number; similarity: number | null }[]> {
    // `$vectorSearch` and `$search` must be the first stage, so these run on the raw collection;
    // both pipelines carry the workspace and status filter themselves (and `search` checks again).
    const text = await this.rawChunks.aggregate<KbChunkDoc>(atlasTextPipeline(tenantId, query, limit)).toArray();
    const vector = queryVector
      ? await this.rawChunks
          .aggregate<KbChunkDoc & { _vectorScore: number }>(atlasVectorPipeline(tenantId, this.embeddings!.modelId, queryVector, limit))
          .toArray()
      : [];
    const merged = new Map<string, { chunk: KbChunkDoc; textScore: number; similarity: number | null }>();
    text.forEach((chunk, rank) => merged.set(chunk._id.toHexString(), { chunk, textScore: text.length - rank, similarity: null }));
    for (const { _vectorScore, ...chunk } of vector) {
      // Atlas reports cosine as (1 + cos) / 2.
      const similarity = 2 * _vectorScore - 1;
      const existing = merged.get(chunk._id.toHexString());
      if (existing) existing.similarity = similarity;
      else merged.set(chunk._id.toHexString(), { chunk, textScore: 0, similarity });
    }
    return [...merged.values()];
  }
}

/**
 * Creates the Atlas Search indexes of `kb_chunks` that don't exist yet and
 * returns the names of those still missing afterwards (they build
 * asynchronously). Only for `KB_RETRIEVAL=atlas`; a plain mongod has no
 * search indexes.
 */
export async function ensureKbSearchIndexes(db: Db, dimensions: number, create: boolean): Promise<string[]> {
  const collection = db.collection(Collections.kbChunks);
  const existing = new Set((await collection.listSearchIndexes().toArray()).map((index) => String(index.name)));
  const wanted = kbSearchIndexDefinitions(dimensions);
  const missing = wanted.filter((index) => !existing.has(index.name));
  if (create && missing.length > 0) await collection.createSearchIndexes(missing);
  return create ? [] : missing.map((index) => index.name);
}
