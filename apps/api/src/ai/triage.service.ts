import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import {
  TRIAGE_PROMPT_VERSION,
  guessLanguage,
  matchTriageRules,
  parseTriageOutput,
  type TriageFailureCode,
  type TriageSuggestion,
} from "@helpharbor/contracts";
import { type Db, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import { Collections, type TriageModelRunDoc, type TriageSuggestionDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { TicketStore } from "../tickets/ticket-store";
import { AI_PROVIDER, type AiCallMetadata, type AiProvider, AiProviderError } from "./ai-provider";
import { TRIAGE_SYSTEM_PROMPT, triageInput } from "./triage-prompt";

const DUPLICATE_KEY = 11000;
const LIST_LIMIT = 20;

export function toTriageSuggestion(doc: TriageSuggestionDoc): TriageSuggestion {
  return {
    id: doc._id.toHexString(),
    ticketId: doc.ticketId.toHexString(),
    jobId: doc.jobId,
    status: doc.status,
    source: doc.source,
    ruleId: doc.ruleId,
    categoryId: doc.categoryId,
    priority: doc.priority,
    language: doc.language,
    confidence: doc.confidence,
    reasons: doc.reasons,
    failureCode: doc.failureCode,
    model: doc.model,
    requestedAt: doc.requestedAt.toISOString(),
    completedAt: doc.completedAt?.toISOString() ?? null,
  };
}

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

type Outcome = Pick<
  TriageSuggestionDoc,
  "status" | "source" | "ruleId" | "categoryId" | "priority" | "language" | "confidence" | "reasons" | "failureCode" | "model"
>;

function failed(code: TriageFailureCode, model: TriageModelRunDoc | null): Outcome {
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
 * Rule-first triage. Keyword rules decide when they match; otherwise the AI
 * provider gets the masked ticket text and the allowlisted categories, and
 * its output must pass `parseTriageOutput`. The result is stored as a
 * `pending` suggestion (or `failed` with a code) and never touches the
 * ticket: an agent decides what to apply.
 */
@Injectable()
export class TriageService {
  private readonly logger = new Logger("TriageService");
  private readonly suggestions: TenantScopedCollection<TriageSuggestionDoc>;

  constructor(
    @Inject(MONGO_DB) db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AI_PROVIDER) private readonly provider: AiProvider | null,
    private readonly store: TicketStore,
  ) {
    this.suggestions = new TenantScopedCollection(db.collection<TriageSuggestionDoc>(Collections.triageSuggestions));
  }

  async list(auth: TenantAuthContext, ticketId: ObjectId): Promise<TriageSuggestion[]> {
    const tenantId = auth.tenant.id;
    await this.ticketOf(tenantId, ticketId);
    const docs = await this.suggestions
      .find({ tenantId, ticketId }, { sort: { requestedAt: -1, _id: -1 }, limit: LIST_LIMIT })
      .toArray();
    return docs.map(toTriageSuggestion);
  }

  async get(tenantId: ObjectId, id: ObjectId): Promise<TriageSuggestionDoc> {
    const doc = await this.suggestions.findOne({ tenantId, _id: id });
    if (!doc) throw ApiError.notFound("Triage suggestion");
    return doc;
  }

  /**
   * Stores a `queued` suggestion for the ticket, or returns the one already
   * queued (`created: false`), so repeated clicks start one job.
   */
  async request(auth: TenantAuthContext, ticketId: ObjectId, now = new Date()): Promise<{ doc: TriageSuggestionDoc; created: boolean }> {
    const tenantId = auth.tenant.id;
    const ticket = await this.ticketOf(tenantId, ticketId);
    if (ticket.status === "closed") {
      throw new ApiError(HttpStatus.CONFLICT, "ticket_closed", "This ticket is closed; there is nothing to triage");
    }
    const existing = await this.suggestions.findOne({ tenantId, ticketId, status: "queued" });
    if (existing) return { doc: existing, created: false };

    const _id = new ObjectId();
    const doc: TriageSuggestionDoc = {
      _id,
      tenantId,
      ticketId,
      ticketVersion: null,
      jobId: `triage-${_id.toHexString()}`,
      status: "queued",
      source: null,
      ruleId: null,
      categoryId: null,
      priority: null,
      language: null,
      confidence: null,
      reasons: [],
      failureCode: null,
      model: null,
      requestedBy: auth.user._id,
      requestedAt: now,
      completedAt: null,
    };
    try {
      await this.suggestions.insertOne(doc);
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY)) throw error;
      const raced = await this.suggestions.findOne({ tenantId, ticketId, status: "queued" });
      if (!raced) throw error;
      return { doc: raced, created: false };
    }
    return { doc, created: true };
  }

  /** Removes a queued suggestion whose job could not be enqueued, so the agent can ask again. */
  async discardQueued(doc: TriageSuggestionDoc): Promise<void> {
    await this.suggestions.deleteOne({ tenantId: doc.tenantId, _id: doc._id, status: "queued" });
  }

  /**
   * The job body. Safe to run twice: only a `queued` suggestion is completed,
   * so a redelivered job finds nothing to do. Returns the stored suggestion.
   */
  async run(tenantId: ObjectId, suggestionId: ObjectId, now: () => Date = () => new Date()): Promise<TriageSuggestionDoc> {
    const doc = await this.get(tenantId, suggestionId);
    if (doc.status !== "queued") return doc;

    const ticket = await this.ticketOf(tenantId, doc.ticketId);
    const first = await this.store.messages.findOne(
      { tenantId, ticketId: ticket._id, direction: "inbound" },
      { sort: { occurredAt: 1, _id: 1 } },
    );
    const input = triageInput(ticket.subject, first?.bodyText ?? "");
    const outcome = await this.decide(input);

    const completed = await this.suggestions.findOneAndUpdate(
      { tenantId, _id: suggestionId, status: "queued" },
      { $set: { ...outcome, ticketVersion: ticket.version, completedAt: now() } },
      { returnDocument: "after" },
    );
    if (!completed) return this.get(tenantId, suggestionId);
    const via = completed.source ?? completed.failureCode ?? "?";
    this.logger.log(`triage ${completed.jobId}: ${completed.status} (${via})`);
    if (completed.status !== "pending") return completed;
    const newest = await this.keepNewestPending(tenantId, ticket._id);
    return newest?.equals(completed._id) ? completed : this.get(tenantId, suggestionId);
  }

  /**
   * Leaves only the most recently requested pending suggestion of a ticket
   * up for review and supersedes the rest. Every job ends with this step, so
   * one job's result landing after another job's cleanup still converges on
   * the newest request's suggestion. Returns its id.
   */
  async keepNewestPending(tenantId: ObjectId, ticketId: ObjectId): Promise<ObjectId | null> {
    const newest = await this.suggestions.findOne(
      { tenantId, ticketId, status: "pending" },
      { sort: { requestedAt: -1, _id: -1 } },
    );
    if (!newest) return null;
    await this.suggestions.updateMany(
      { tenantId, ticketId, status: "pending", _id: { $ne: newest._id } },
      { $set: { status: "superseded" } },
    );
    return newest._id;
  }

  private async decide(input: string): Promise<Outcome> {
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
    if (!this.provider) return failed("ai_disabled", null);

    let result;
    try {
      result = await this.provider.generateObject({
        task: "triage",
        promptVersion: TRIAGE_PROMPT_VERSION,
        system: TRIAGE_SYSTEM_PROMPT,
        input,
        timeoutMs: this.config.AI_TIMEOUT_MS,
      });
    } catch (error) {
      if (!(error instanceof AiProviderError)) throw error;
      this.logger.warn(`triage provider ${this.provider.name} failed: ${error.code} (${error.message})`);
      return failed(error.code, modelRun({ provider: this.provider.name, modelId: this.provider.modelId, inputTokens: null, outputTokens: null, latencyMs: error.latencyMs }));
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

  private async ticketOf(tenantId: ObjectId, ticketId: ObjectId) {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId });
    if (!ticket) throw ApiError.notFound("Ticket");
    return ticket;
  }
}
