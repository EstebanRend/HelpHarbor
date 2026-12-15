import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import {
  DRAFT_PROMPT_VERSION,
  REPLY_DRAFT_LABEL,
  parseDraftOutput,
  type DraftFailureCode,
  type ReplyDraft,
} from "@helpharbor/contracts";
import { type Db, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import { Collections, type DraftCitationDoc, type ReplyDraftDoc, type TriageModelRunDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { KbRetriever } from "../kb/kb-retriever";
import { TicketStore } from "../tickets/ticket-store";
import { AI_PROVIDER, type AiProvider, AiProviderError } from "./ai-provider";
import { DRAFT_SYSTEM_PROMPT, draftInput, draftQuery, type DraftSource } from "./draft-prompt";

const LIST_LIMIT = 10;

export function toReplyDraft(doc: ReplyDraftDoc): ReplyDraft {
  return {
    id: doc._id.toHexString(),
    ticketId: doc.ticketId.toHexString(),
    ticketVersion: doc.ticketVersion,
    status: doc.status,
    label: REPLY_DRAFT_LABEL,
    body: doc.body,
    citations: doc.citations.map((c) => ({
      marker: c.marker,
      articleId: c.articleId.toHexString(),
      articleVersion: c.articleVersion,
      chunkId: c.chunkId.toHexString(),
      heading: c.heading,
      excerpt: c.excerpt,
    })),
    uncitedSentences: doc.uncitedSentences,
    unsupportedQuestions: doc.unsupportedQuestions,
    failureCode: doc.failureCode,
    retrieval: {
      mode: doc.retrieval.mode,
      embeddingModel: doc.retrieval.embeddingModel,
      sources: doc.retrieval.candidates.length,
    },
    model: doc.model,
    createdAt: doc.createdAt.toISOString(),
  };
}

/**
 * Cited reply drafts. The ticket's subject and latest customer message
 * (masked) are the query; hybrid retrieval picks up to five published chunks
 * of the workspace. Without a relevant chunk no model is called and the draft
 * is stored as `no_coverage` (a KB gap). Otherwise the model must cite the
 * numbered chunks; a draft citing anything else is discarded as
 * `invalid_citation`. Drafts never change the ticket.
 */
@Injectable()
export class ReplyDraftsService {
  private readonly logger = new Logger("ReplyDrafts");
  private readonly drafts: TenantScopedCollection<ReplyDraftDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider | null,
    private readonly store: TicketStore,
    private readonly retriever: KbRetriever,
  ) {
    this.drafts = new TenantScopedCollection(db.collection<ReplyDraftDoc>(Collections.replyDrafts));
  }

  async list(auth: TenantAuthContext, ticketId: ObjectId): Promise<ReplyDraft[]> {
    const tenantId = auth.tenant.id;
    await this.ticketOf(tenantId, ticketId);
    const docs = await this.drafts.find({ tenantId, ticketId }, { sort: { createdAt: -1, _id: -1 }, limit: LIST_LIMIT }).toArray();
    return docs.map(toReplyDraft);
  }

  async generate(auth: TenantAuthContext, ticketId: ObjectId, now = new Date()): Promise<ReplyDraftDoc> {
    const tenantId = auth.tenant.id;
    const ticket = await this.ticketOf(tenantId, ticketId);
    if (ticket.status === "closed") {
      throw new ApiError(HttpStatus.CONFLICT, "ticket_closed", "This ticket is closed; there is nothing to reply to");
    }
    const latest = await this.store.messages.findOne(
      { tenantId, ticketId, direction: "inbound" },
      { sort: { occurredAt: -1, _id: -1 } },
    );
    const query = draftQuery(ticket.subject, latest?.bodyText ?? "");
    const retrieval = await this.retriever.search(tenantId, query);
    const sources: (DraftSource & { chunkId: ObjectId; articleId: ObjectId; articleVersion: number })[] = retrieval.hits.map((hit, i) => ({
      marker: i + 1,
      title: hit.chunk.title,
      heading: hit.chunk.heading,
      text: hit.chunk.text,
      chunkId: hit.chunk._id,
      articleId: hit.chunk.articleId,
      articleVersion: hit.chunk.articleVersion,
    }));

    const doc: ReplyDraftDoc = {
      _id: new ObjectId(),
      tenantId,
      ticketId,
      ticketVersion: ticket.version,
      status: "no_coverage",
      body: null,
      citations: [],
      uncitedSentences: [],
      unsupportedQuestions: [],
      failureCode: null,
      retrieval: {
        mode: retrieval.mode,
        embeddingModel: retrieval.embeddingModel,
        queryTerms: retrieval.queryTerms,
        candidates: retrieval.hits.map((hit) => ({ chunkId: hit.chunk._id, score: hit.score })),
      },
      model: null,
      requestedBy: auth.user._id,
      createdAt: now,
    };

    if (sources.length > 0) Object.assign(doc, await this.write(query, sources));
    await this.drafts.insertOne(doc);
    this.logger.log(
      `draft ${doc._id.toHexString()}: ${doc.status}${doc.failureCode ? ` (${doc.failureCode})` : ""}, ${sources.length} sources, ${doc.citations.length} cited`,
    );
    return doc;
  }

  /** Calls the model with the sources and validates its citations. */
  private async write(
    query: string,
    sources: readonly (DraftSource & { chunkId: ObjectId; articleId: ObjectId; articleVersion: number })[],
  ): Promise<Partial<ReplyDraftDoc>> {
    const failed = (failureCode: DraftFailureCode, model: TriageModelRunDoc | null = null): Partial<ReplyDraftDoc> => ({
      status: "failed",
      failureCode,
      model,
    });
    if (!this.provider) return failed("ai_disabled");
    const meta = (r: { inputTokens: number | null; outputTokens: number | null; latencyMs: number }): TriageModelRunDoc => ({
      provider: this.provider!.name,
      modelId: this.provider!.modelId,
      promptVersion: DRAFT_PROMPT_VERSION,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      latencyMs: Math.round(r.latencyMs),
    });
    let result;
    try {
      result = await this.provider.generateObject({
        task: "reply_draft",
        promptVersion: DRAFT_PROMPT_VERSION,
        system: DRAFT_SYSTEM_PROMPT,
        input: draftInput(query, sources),
        timeoutMs: this.config.AI_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof AiProviderError)) throw error;
      this.logger.warn(`draft provider ${this.provider.name} failed: ${error.code} (${error.message})`);
      return failed(error.code, meta({ inputTokens: null, outputTokens: null, latencyMs: error.latencyMs }));
    }
    const model = meta(result);
    const parsed = parseDraftOutput(result.raw, sources.length);
    if (!parsed.ok) return failed(parsed.code, model);
    const citations: DraftCitationDoc[] = parsed.markers.map((marker) => {
      const source = sources[marker - 1]!;
      return {
        marker,
        articleId: source.articleId,
        articleVersion: source.articleVersion,
        chunkId: source.chunkId,
        heading: source.heading,
        excerpt: source.text,
      };
    });
    return {
      status: "ready",
      body: parsed.body,
      citations,
      uncitedSentences: parsed.uncitedSentences,
      unsupportedQuestions: parsed.unsupportedQuestions,
      failureCode: null,
      model,
    };
  }

  private async ticketOf(tenantId: ObjectId, ticketId: ObjectId) {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId });
    if (!ticket) throw ApiError.notFound("Ticket");
    return ticket;
  }
}
