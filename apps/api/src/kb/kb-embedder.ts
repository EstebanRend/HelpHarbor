import { Inject, Injectable, Logger } from "@nestjs/common";
import { type Collection, type Db, type Filter, MongoClient, type ObjectId } from "mongodb";
import { AiProviderError } from "../ai/ai-provider";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_CLIENT, MONGO_DB } from "../database/database.module";
import { Collections, type KbArticleDoc, type KbArticleVersionDoc, type KbChunkDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { EMBEDDING_PROVIDER, type EmbeddingProvider } from "./embeddings";
import { chunkEmbeddingText, replaceArticleChunks } from "./kb-chunks";

const BATCH = 32;
const BACKFILL_LIMIT = 500;
const EMBED_LIMIT = 2_000;

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
} as const;

export interface EmbedRunResult {
  chunked: number;
  embedded: number;
  failed: number;
}

/**
 * Keeps `kb_chunks` complete and embedded with the configured model:
 *
 * - backfill: a published article without chunks of its published version
 *   (published before chunking existed) is chunked, re-reading the article
 *   inside a transaction so a concurrent publish wins;
 * - embed: every chunk whose `embeddingModel` differs from the current model
 *   (null, or an older model after a change) is embedded again.
 *
 * The update only lands if the chunk still has the text that was embedded,
 * so it is safe to run on several instances at once.
 */
@Injectable()
export class KbEmbedder {
  private readonly logger = new Logger("KbEmbedder");
  private readonly rawChunks: Collection<KbChunkDoc>;
  private readonly chunks: TenantScopedCollection<KbChunkDoc>;
  private readonly articles: Collection<KbArticleDoc>;
  private readonly versions: TenantScopedCollection<KbArticleVersionDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    @Inject(MONGO_CLIENT) private readonly client: MongoClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(EMBEDDING_PROVIDER) private readonly provider: EmbeddingProvider | null,
  ) {
    // Unscoped handles: the sweep works across workspaces, and every write below names the chunk's own tenantId.
    this.rawChunks = db.collection<KbChunkDoc>(Collections.kbChunks);
    this.articles = db.collection<KbArticleDoc>(Collections.kbArticles);
    this.chunks = new TenantScopedCollection(this.rawChunks);
    this.versions = new TenantScopedCollection(db.collection<KbArticleVersionDoc>(Collections.kbArticleVersions));
  }

  get modelId(): string | null {
    return this.provider?.modelId ?? null;
  }

  async runOnce(now = new Date()): Promise<EmbedRunResult> {
    const chunked = await this.backfill(now);
    const { embedded, failed } = await this.embedPending({}, now);
    if (chunked + embedded + failed > 0) this.logger.log(`kb chunks: ${chunked} articles chunked, ${embedded} embedded, ${failed} failed`);
    return { chunked, embedded, failed };
  }

  /** Chunks published articles that have no chunks of their published version. Returns how many articles. */
  async backfill(now = new Date()): Promise<number> {
    const heads = await this.articles
      .find({ publishedVersion: { $ne: null } }, { projection: { tenantId: 1, publishedVersion: 1 }, limit: BACKFILL_LIMIT, sort: { updatedAt: -1 } })
      .toArray();
    let done = 0;
    for (const head of heads) {
      const has = await this.chunks.countDocuments(
        { tenantId: head.tenantId, articleId: head._id, articleVersion: head.publishedVersion! },
        { limit: 1 },
      );
      if (has > 0) continue;
      const session = this.client.startSession();
      try {
        await session.withTransaction(async () => {
          const current = await this.articles.findOne({ _id: head._id, tenantId: head.tenantId }, { session });
          if (!current || current.publishedVersion === null) return;
          const version = await this.versions.findOne(
            { tenantId: current.tenantId, articleId: current._id, number: current.publishedVersion, status: "published" },
            { session },
          );
          if (version) await replaceArticleChunks(this.chunks, version, session, now);
        }, TRANSACTION_OPTIONS);
        done += 1;
      } finally {
        await session.endSession();
      }
    }
    return done;
  }

  /**
   * Embeds chunks not embedded with the current model, optionally only one
   * workspace or article (right after publishing). Provider failures leave
   * the chunks for the next sweep; retrieval meanwhile uses text search.
   */
  async embedPending(scope: { tenantId?: ObjectId; articleId?: ObjectId }, now = new Date()): Promise<{ embedded: number; failed: number }> {
    const provider = this.provider;
    if (!provider) return { embedded: 0, failed: 0 };
    const filter: Filter<KbChunkDoc> = { embeddingModel: { $ne: provider.modelId } };
    if (scope.tenantId) filter.tenantId = scope.tenantId;
    if (scope.articleId) filter.articleId = scope.articleId;
    const pending = await this.rawChunks
      .find(filter, { projection: { tenantId: 1, title: 1, heading: 1, text: 1, textHash: 1 }, sort: { _id: 1 }, limit: EMBED_LIMIT })
      .toArray();
    let embedded = 0;
    let failed = 0;
    for (let at = 0; at < pending.length; at += BATCH) {
      const batch = pending.slice(at, at + BATCH);
      let vectors: number[][];
      try {
        vectors = await provider.embed(batch.map(chunkEmbeddingText), this.config.AI_TIMEOUT_MS);
      } catch (error) {
        if (!(error instanceof AiProviderError)) throw error;
        this.logger.warn(`embedding ${batch.length} chunks with ${provider.modelId} failed: ${error.code}`);
        failed += batch.length;
        continue;
      }
      for (const [i, chunk] of batch.entries()) {
        const result = await this.chunks.updateOne(
          { tenantId: chunk.tenantId, _id: chunk._id, textHash: chunk.textHash },
          { $set: { embedding: vectors[i]!, embeddingModel: provider.modelId, embeddedAt: now } },
        );
        embedded += result.modifiedCount;
      }
    }
    return { embedded, failed };
  }
}
