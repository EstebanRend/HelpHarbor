import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import {
  type TicketDetail,
  type TriageDecision,
  type TriageFailureCode,
  type TriagePreview,
  type TriageSuggestion,
} from "@helpharbor/contracts";
import { type Db, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import {
  Collections,
  type TicketDoc,
  type TriageDecisionDoc,
  type TriageSuggestionDoc,
} from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { RetryableJobError } from "../jobs/job-runner";
import { SlaService } from "../sla/sla.service";
import { toTicketSla } from "../sla/sla-terms";
import type { IfMatch } from "../tickets/presenters";
import { requireVersion, TicketCommandsService } from "../tickets/ticket-commands.service";
import { TicketStore } from "../tickets/ticket-store";
import { AI_PROVIDER, type AiProvider } from "./ai-provider";
import { decideTriage } from "./triage-decide";
import { triageInput } from "./triage-prompt";

const DUPLICATE_KEY = 11000;
const LIST_LIMIT = 20;

/** Provider failures another attempt may fix; the rest (unknown category, AI off) are final at once. */
export const RETRYABLE_TRIAGE_FAILURES: ReadonlySet<TriageFailureCode> = new Set(["model_unavailable", "timeout", "invalid_output"]);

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
    ticketVersion: doc.ticketVersion,
    decision: doc.decision
      ? {
          decision: doc.decision.decision,
          decidedBy: doc.decision.decidedBy.toHexString(),
          decidedAt: doc.decision.decidedAt.toISOString(),
          reason: doc.decision.reason,
          appliedPriority: doc.decision.appliedPriority,
        }
      : null,
    requestedAt: doc.requestedAt.toISOString(),
    completedAt: doc.completedAt?.toISOString() ?? null,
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
    private readonly commands: TicketCommandsService,
    private readonly sla: SlaService,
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
      decision: null,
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
   * With `retryTransient`, a model outage, timeout or malformed answer throws
   * `RetryableJobError` and stores nothing, so the job tries again; without
   * it (the last attempt) the failure is stored and agents triage by hand.
   */
  async run(
    tenantId: ObjectId,
    suggestionId: ObjectId,
    now: () => Date = () => new Date(),
    options: { retryTransient?: boolean } = {},
  ): Promise<TriageSuggestionDoc> {
    const doc = await this.get(tenantId, suggestionId);
    if (doc.status !== "queued") return doc;

    const ticket = await this.ticketOf(tenantId, doc.ticketId);
    const first = await this.store.messages.findOne(
      { tenantId, ticketId: ticket._id, direction: "inbound" },
      { sort: { occurredAt: 1, _id: 1 } },
    );
    const input = triageInput(ticket.subject, first?.bodyText ?? "");
    const outcome = await decideTriage(input, this.provider, this.config.AI_TIMEOUT_MS, (error) =>
      this.logger.warn(`triage provider ${this.provider?.name ?? "?"} failed: ${error.code} (${error.message})`),
    );
    if (options.retryTransient && outcome.status === "failed" && outcome.failureCode && RETRYABLE_TRIAGE_FAILURES.has(outcome.failureCode)) {
      throw new RetryableJobError(outcome.failureCode);
    }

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
   * Called when the job is dead-lettered: a still-queued suggestion becomes
   * `failed` with `job_failed`, so the ticket is not left waiting and agents
   * can ask again or triage by hand.
   */
  async markJobFailed(tenantId: ObjectId, suggestionId: ObjectId, now = new Date()): Promise<void> {
    await this.suggestions.updateOne(
      { tenantId, _id: suggestionId, status: "queued" },
      { $set: { status: "failed", failureCode: "job_failed", completedAt: now } },
    );
  }

  /**
   * Puts a `job_failed` suggestion back to `queued` for a manual retry.
   * 409 `already_queued` when the ticket has another queued suggestion,
   * 409 `job_not_retryable` when the suggestion is no longer `job_failed`.
   */
  async requeueJobFailed(tenantId: ObjectId, suggestionId: ObjectId): Promise<void> {
    try {
      const requeued = await this.suggestions.findOneAndUpdate(
        { tenantId, _id: suggestionId, status: "failed", failureCode: "job_failed" },
        { $set: { status: "queued", failureCode: null, completedAt: null } },
        { returnDocument: "after" },
      );
      if (!requeued) {
        throw new ApiError(HttpStatus.CONFLICT, "job_not_retryable", "The suggestion this job was for has changed since the job failed");
      }
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY)) throw error;
      throw new ApiError(HttpStatus.CONFLICT, "already_queued", "Triage is already queued for this ticket");
    }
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

  /**
   * What accepting a suggestion would do to the ticket now: the priority
   * change and the SLA terms it would get. Reads only.
   */
  async preview(auth: TenantAuthContext, ticketId: ObjectId, suggestionId: ObjectId, now = new Date()): Promise<TriagePreview> {
    const tenantId = auth.tenant.id;
    const ticket = await this.ticketOf(tenantId, ticketId);
    const doc = await this.suggestionOf(tenantId, ticketId, suggestionId);
    const target = doc.priority;
    const priorityChange = target !== null && target !== ticket.priority;
    let sla: TriagePreview["sla"] = null;
    if (ticket.sla) {
      const current = toTicketSla(ticket.sla);
      if (!priorityChange) {
        sla = { current, suggested: current, breachesNow: [] };
      } else {
        const preview = await this.sla.previewPriorityChange(ticket, target, now);
        if (preview) sla = { current, suggested: toTicketSla(preview.sla), breachesNow: preview.breachesNow };
      }
    }
    return {
      suggestion: toTriageSuggestion(doc),
      ticket: { id: ticket._id.toHexString(), version: ticket.version, priority: ticket.priority },
      ticketChanged: doc.ticketVersion !== null && doc.ticketVersion !== ticket.version,
      priorityChange,
      sla,
    };
  }

  /**
   * Accepts or rejects a pending suggestion, once. Accepting needs the
   * ticket's `If-Match` and sets the suggested priority through the ticket
   * commands (events, SLA re-targeting, outbox), marking the suggestion in
   * the same transaction; rejecting touches only the suggestion.
   */
  async decideSuggestion(
    auth: TenantAuthContext,
    ticketId: ObjectId,
    suggestionId: ObjectId,
    ifMatch: IfMatch,
    decision: TriageDecision,
    now = new Date(),
  ): Promise<{ suggestion: TriageSuggestionDoc; ticket: TicketDoc; detail: TicketDetail }> {
    const tenantId = auth.tenant.id;
    const pending = { tenantId, ticketId, _id: suggestionId, status: "pending" as const };

    if (decision.decision === "reject") {
      const ticket = await this.ticketOf(tenantId, ticketId);
      const record: TriageDecisionDoc = {
        decision: "reject",
        decidedBy: auth.user._id,
        decidedAt: now,
        reason: decision.reason ? decision.reason : null,
        appliedPriority: false,
      };
      const rejected = await this.suggestions.findOneAndUpdate(
        pending,
        { $set: { status: "rejected", decision: record } },
        { returnDocument: "after" },
      );
      if (!rejected) throw await this.notPending(tenantId, ticketId, suggestionId);
      this.logger.log(`triage ${rejected.jobId}: rejected`);
      return { suggestion: rejected, ticket, detail: await this.commands.detailOf(tenantId, ticket, now) };
    }

    requireVersion(ifMatch);
    // Checked before the transaction so an unknown or decided suggestion answers without touching the ticket.
    const before = await this.suggestionOf(tenantId, ticketId, suggestionId);
    if (before.status !== "pending" || before.priority === null) throw await this.notPending(tenantId, ticketId, suggestionId);
    const priority = before.priority;

    let accepted: TriageSuggestionDoc | null = null;
    const outcome = await this.commands.update(auth, ticketId, ifMatch, { priority }, now, async (session, ticket) => {
      const record: TriageDecisionDoc = {
        decision: "accept",
        decidedBy: auth.user._id,
        decidedAt: now,
        reason: null,
        appliedPriority: ticket.version !== requireVersion(ifMatch),
      };
      accepted = await this.suggestions.findOneAndUpdate(
        { ...pending, priority },
        { $set: { status: "accepted", decision: record } },
        { returnDocument: "after", session },
      );
      if (!accepted) throw await this.notPending(tenantId, ticketId, suggestionId);
    });
    const doc = accepted as TriageSuggestionDoc | null;
    if (!doc) throw new Error("accepted suggestion missing after commit");
    this.logger.log(`triage ${doc.jobId}: accepted (${doc.decision?.appliedPriority ? "priority applied" : "priority unchanged"})`);
    return { suggestion: doc, ticket: outcome.ticket, detail: outcome.body };
  }

  private async suggestionOf(tenantId: ObjectId, ticketId: ObjectId, suggestionId: ObjectId): Promise<TriageSuggestionDoc> {
    const doc = await this.suggestions.findOne({ tenantId, ticketId, _id: suggestionId });
    if (!doc) throw ApiError.notFound("Triage suggestion");
    return doc;
  }

  /** 409 `suggestion_not_pending` with the suggestion as it is now (404 when it does not exist). */
  private async notPending(tenantId: ObjectId, ticketId: ObjectId, suggestionId: ObjectId): Promise<ApiError> {
    const current = await this.suggestions.findOne({ tenantId, ticketId, _id: suggestionId });
    if (!current) return ApiError.notFound("Triage suggestion");
    return new ApiError(
      HttpStatus.CONFLICT,
      "suggestion_not_pending",
      `This suggestion is ${current.status} and can no longer be accepted or rejected`,
      undefined,
      { suggestion: toTriageSuggestion(current) },
    );
  }

  private async ticketOf(tenantId: ObjectId, ticketId: ObjectId) {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId });
    if (!ticket) throw ApiError.notFound("Ticket");
    return ticket;
  }
}
