import { createHash } from "node:crypto";
import { chunkKbArticle, searchTerms } from "@helpharbor/contracts";
import { type ClientSession, ObjectId } from "mongodb";
import type { KbArticleVersionDoc, KbChunkDoc } from "../database/documents";
import type { TenantScopedCollection } from "../database/tenant-scoped-collection";

export function chunkTextHash(heading: string, text: string): string {
  return createHash("sha256").update(`${heading}\n${text}`).digest("hex");
}

/** What the embedder embeds for a chunk: the article title and heading give the text its context. */
export function chunkEmbeddingText(chunk: Pick<KbChunkDoc, "title" | "heading" | "text">): string {
  return `${chunk.title}\n${chunk.heading}\n${chunk.text}`;
}

/** Chunk documents of a published version, without embeddings yet. */
export function chunkDocsFor(version: KbArticleVersionDoc, now: Date): KbChunkDoc[] {
  return chunkKbArticle(version.title, version.bodyMarkdown).map((chunk) => ({
    _id: new ObjectId(),
    tenantId: version.tenantId,
    articleId: version.articleId,
    articleVersion: version.number,
    status: "published",
    index: chunk.index,
    title: version.title,
    heading: chunk.heading,
    text: chunk.text,
    terms: searchTerms(`${version.title} ${chunk.heading} ${chunk.text}`),
    textHash: chunkTextHash(chunk.heading, chunk.text),
    embeddingModel: null,
    embedding: null,
    embeddedAt: null,
    createdAt: now,
  }));
}

/**
 * Makes the article's chunks those of `version`, inside the caller's
 * transaction: chunks of the previous version disappear in the same commit
 * that publishes the new one, so retrieval never sees a superseded text.
 */
export async function replaceArticleChunks(
  chunks: TenantScopedCollection<KbChunkDoc>,
  version: KbArticleVersionDoc,
  session: ClientSession,
  now: Date,
): Promise<number> {
  await chunks.deleteMany({ tenantId: version.tenantId, articleId: version.articleId }, { session });
  const docs = chunkDocsFor(version, now);
  if (docs.length > 0) await chunks.insertMany(docs, { session });
  return docs.length;
}
