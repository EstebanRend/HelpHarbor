import { createHash } from "node:crypto";
import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import {
  hasPermission,
  statusChangeProblem,
  type TicketDetail,
  type TicketPriority,
  type TicketReply,
  type TicketReplyResult,
  type TicketStatus,
  type TicketUpdate,
  type VersionConflictLatest,
} from "@helpharbor/contracts";
import { type ClientSession, MongoClient, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_CLIENT } from "../database/database.module";
import type { EventActor, MessageDoc, TicketDoc, TicketEventDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import type { SlaChange } from "../sla/sla-clocks";
import { SlaService } from "../sla/sla.service";
import { TenancyRepository } from "../tenants/tenancy.repository";
import { effectiveSolvedAt, type IfMatch, toTicketDetail, toTicketMessage, type TicketRules } from "./presenters";
import { TicketStore } from "./ticket-store";

const DUPLICATE_KEY = 11000;
const SUBJECT_MAX = 300;
/** Messages returned with a version conflict, newest last. */
const CONFLICT_MESSAGES = 20;

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
} as const;

/** Thrown inside a transaction when the agent's `If-Match` version is not the current one. */
class StaleVersion extends Error {}

const STATUS_PROBLEM_MESSAGES = {
  ticket_closed: "This ticket is closed and can no longer change; a customer reply starts a follow-up ticket",
  invalid_transition: "The ticket cannot move to that status from its current status",
  reopen_window_expired: "The reopen window for this solved ticket has passed; close it, or let the customer write back",
} as const;

function ticketClosed(): ApiError {
  return new ApiError(HttpStatus.CONFLICT, "ticket_closed", STATUS_PROBLEM_MESSAGES.ticket_closed);
}

function statusProblem(from: TicketStatus, to: TicketStatus, ticket: TicketDoc, rules: TicketRules): ApiError | null {
  const problem = statusChangeProblem(from, to, { solvedAt: effectiveSolvedAt(ticket), ...rules });
  return problem ? new ApiError(HttpStatus.CONFLICT, problem, STATUS_PROBLEM_MESSAGES[problem]) : null;
}

/** 428 without `If-Match`; 412 when it cannot name a version of this ticket. */
export function requireVersion(ifMatch: IfMatch): number {
  if (ifMatch.state === "missing") {
    throw new ApiError(
      HttpStatus.PRECONDITION_REQUIRED,
      "precondition_required",
      "Send If-Match with the ticket's current ETag",
    );
  }
  if (ifMatch.state === "unusable") {
    throw new ApiError(
      HttpStatus.PRECONDITION_FAILED,
      "precondition_failed",
      "If-Match must be this ticket's ETag, exactly as the API sent it",
    );
  }
  return ifMatch.version;
}

/** Fingerprint of a reply command; a retry with the same key must send the same command. */
export function replyRequestHash(ticketId: ObjectId, reply: TicketReply): string {
  return createHash("sha256")
    .update(
      JSON.stringify([ticketId.toHexString(), reply.kind, reply.bodyText, reply.statusAfter ?? null]),
    )
    .digest("hex");
}

function replySubject(subject: string): string {
  const base = /^re:/i.test(subject) ? subject : `Re: ${subject}`;
  return base.slice(0, SUBJECT_MAX);
}

export interface CommandOutcome<T> {
  status: HttpStatus.OK | HttpStatus.CREATED;
  replayed: boolean;
  body: T;
  /** Version of the ticket after the command, for the response `ETag`. */
  ticket: TicketDoc;
}

/**
 * Write side of tickets: replies, internal notes and property changes. Every
 * command checks the agent's `If-Match` version and the status machine, and
 * writes the change, its ticket events and outbox entries in one transaction.
 */
@Injectable()
export class TicketCommandsService {
  constructor(
    @Inject(MONGO_CLIENT) private readonly client: MongoClient,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly store: TicketStore,
    private readonly tenancy: TenancyRepository,
    private readonly sla: SlaService,
  ) {}

  rules(now: Date): TicketRules {
    return { now, reopenWindowDays: this.config.TICKET_REOPEN_WINDOW_DAYS };
  }

  async reply(
    auth: TenantAuthContext,
    ticketId: ObjectId,
    ifMatch: IfMatch,
    idempotencyKey: string,
    reply: TicketReply,
    now = new Date(),
  ): Promise<CommandOutcome<TicketReplyResult>> {
    const expectedVersion = requireVersion(ifMatch);
    const tenantId = auth.tenant.id;
    const requestHash = replyRequestHash(ticketId, reply);

    const earlier = await this.findReplay(auth, idempotencyKey, requestHash);
    if (earlier) return this.replayed(auth, earlier, now);

    try {
      const { ticket, message } = await this.inTransaction((session) =>
        this.replyInTransaction(auth, ticketId, expectedVersion, idempotencyKey, requestHash, reply, now, session),
      );
      return {
        status: HttpStatus.CREATED,
        replayed: false,
        ticket,
        body: { replayed: false, message: toTicketMessage(message), ticket: await this.detail(tenantId, ticket, now) },
      };
    } catch (error) {
      // A concurrent retry with the same key may have committed first: answer with its result.
      const raced = error instanceof StaleVersion || (error instanceof MongoServerError && error.code === DUPLICATE_KEY);
      if (raced) {
        const winner = await this.findReplay(auth, idempotencyKey, requestHash);
        if (winner) return this.replayed(auth, winner, now);
      }
      if (error instanceof StaleVersion) throw await this.versionConflict(tenantId, ticketId, now);
      throw error;
    }
  }

  async update(
    auth: TenantAuthContext,
    ticketId: ObjectId,
    ifMatch: IfMatch,
    update: TicketUpdate,
    now = new Date(),
    /**
     * Extra writes that must commit or fail with the update (e.g. deciding a
     * triage suggestion). Runs in the same transaction after the ticket
     * checks, also when nothing on the ticket changes; throwing aborts both.
     */
    alsoInTransaction?: (session: ClientSession, ticket: TicketDoc) => Promise<void>,
  ): Promise<CommandOutcome<TicketDetail>> {
    const expectedVersion = requireVersion(ifMatch);
    const tenantId = auth.tenant.id;

    if (update.assigneeId) {
      const role = await this.tenancy.findRole(tenantId, new ObjectId(update.assigneeId));
      if (!role) {
        throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, "invalid_assignee", "The assignee is not a member of this workspace", [
          { path: "assigneeId", message: "not a member of this workspace" },
        ]);
      }
    }

    try {
      const ticket = await this.inTransaction(async (session) => {
        const updated = await this.updateInTransaction(auth, ticketId, expectedVersion, update, now, session);
        if (alsoInTransaction) await alsoInTransaction(session, updated);
        return updated;
      });
      return { status: HttpStatus.OK, replayed: false, ticket, body: await this.detail(tenantId, ticket, now) };
    } catch (error) {
      if (error instanceof StaleVersion) throw await this.versionConflict(tenantId, ticketId, now);
      throw error;
    }
  }

  private async inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = this.client.startSession();
    try {
      return await session.withTransaction(work, TRANSACTION_OPTIONS);
    } finally {
      await session.endSession();
    }
  }

  /** Reads the ticket inside the transaction and applies the checks every command shares. */
  private async lockableTicket(
    tenantId: ObjectId,
    ticketId: ObjectId,
    expectedVersion: number,
    session: ClientSession,
  ): Promise<TicketDoc> {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId }, { session });
    if (!ticket) throw ApiError.notFound("Ticket");
    if (ticket.status === "closed") throw ticketClosed();
    if (ticket.version !== expectedVersion) throw new StaleVersion();
    return ticket;
  }

  private async replyInTransaction(
    auth: TenantAuthContext,
    ticketId: ObjectId,
    expectedVersion: number,
    idempotencyKey: string,
    requestHash: string,
    reply: TicketReply,
    now: Date,
    session: ClientSession,
  ): Promise<{ ticket: TicketDoc; message: MessageDoc }> {
    const tenantId = auth.tenant.id;
    const rules = this.rules(now);
    const ticket = await this.lockableTicket(tenantId, ticketId, expectedVersion, session);
    const isPublic = reply.kind === "public";

    let nextStatus: TicketStatus = isPublic && ticket.status === "new" ? "open" : ticket.status;
    if (reply.statusAfter !== undefined && reply.statusAfter !== ticket.status) {
      const problem = statusProblem(ticket.status, reply.statusAfter, ticket, rules);
      if (problem) throw problem;
      nextStatus = reply.statusAfter;
    } else if (reply.statusAfter !== undefined) {
      nextStatus = ticket.status;
    }

    const message: MessageDoc = {
      _id: new ObjectId(),
      tenantId,
      ticketId,
      kind: reply.kind,
      direction: "outbound",
      authorType: "agent",
      authorCustomerId: null,
      authorUserId: auth.user._id,
      authorName: auth.user.displayName,
      subject: isPublic ? replySubject(ticket.subject) : "",
      bodyText: reply.bodyText,
      bodyHtml: null,
      externalMessageId: null,
      threadRefs: [],
      contentHash: null,
      threadMatch: null,
      idempotencyKey,
      requestHash,
      occurredAt: now,
      receivedAt: now,
    };
    await this.store.messages.insertOne(message, { session });

    const actor: EventActor = { type: "user", id: auth.user._id };
    const slaChanges: SlaChange[] = [];
    if (isPublic && !ticket.firstRespondedAt) slaChanges.push({ kind: "first_public_reply" });
    if (nextStatus !== ticket.status) slaChanges.push({ kind: "status", from: ticket.status, to: nextStatus });
    const sla = await this.sla.applyTicketChange(ticket, { kind: "clocks", changes: slaChanges }, now, actor, "command", session);

    const set: Partial<TicketDoc> = { status: nextStatus, updatedAt: now, ...sla?.set };
    if (isPublic && !ticket.firstRespondedAt) set.firstRespondedAt = now;
    if (nextStatus === "solved" && ticket.status !== "solved") set.solvedAt = now;
    const updated = await this.store.tickets.findOneAndUpdate(
      { tenantId, _id: ticketId, version: expectedVersion },
      { $inc: { version: 1, messageCount: 1 }, $max: { lastActivityAt: now }, $set: set },
      { returnDocument: "after", session },
    );
    if (!updated) throw new StaleVersion();

    const events: TicketEventDoc[] = [
      this.event(tenantId, ticketId, isPublic ? "message.sent" : "note.added", actor, now, {
        messageId: message._id,
        kind: reply.kind,
      }),
    ];
    if (nextStatus !== ticket.status) {
      events.push(
        this.event(tenantId, ticketId, "ticket.status_changed", actor, now, {
          from: ticket.status,
          to: nextStatus,
          reason: isPublic ? "agent_replied" : "agent_note",
        }),
      );
    }
    if (sla) events.push(...sla.events);
    await this.store.events.insertMany(events, { session });
    await this.store.outbox.insertMany(
      [
        {
          _id: new ObjectId(),
          tenantId,
          type: "message.created",
          aggregateId: ticketId,
          payload: { messageId: message._id, kind: reply.kind, ticketVersion: updated.version },
          createdAt: now,
          publishedAt: null,
        },
        {
          _id: new ObjectId(),
          tenantId,
          type: "ticket.updated",
          aggregateId: ticketId,
          payload: { version: updated.version, status: updated.status },
          createdAt: now,
          publishedAt: null,
        },
      ],
      { session },
    );
    return { ticket: updated, message };
  }

  private async updateInTransaction(
    auth: TenantAuthContext,
    ticketId: ObjectId,
    expectedVersion: number,
    update: TicketUpdate,
    now: Date,
    session: ClientSession,
  ): Promise<TicketDoc> {
    const tenantId = auth.tenant.id;
    const ticket = await this.lockableTicket(tenantId, ticketId, expectedVersion, session);
    const actor: EventActor = { type: "user", id: auth.user._id };
    const set: Partial<TicketDoc> = {};
    const events: TicketEventDoc[] = [];

    if (update.assigneeId !== undefined) {
      const to = update.assigneeId === null ? null : new ObjectId(update.assigneeId);
      const from = ticket.assigneeId;
      if (!sameId(from, to)) {
        // Taking a ticket or letting go of your own is everyday work; moving anyone else's is a lead's call.
        const self = auth.user._id;
        const touchesOthers = (to !== null && !to.equals(self)) || (from !== null && !from.equals(self));
        if (touchesOthers && !hasPermission(auth.tenant.role, "tickets:assign_others")) {
          throw ApiError.forbidden("Only leads and admins can assign tickets to someone else");
        }
        set.assigneeId = to;
        events.push(this.event(tenantId, ticketId, "ticket.assigned", actor, now, { from, to }));
      }
    }

    if (update.priority !== undefined && update.priority !== ticket.priority) {
      set.priority = update.priority;
      events.push(
        this.event(tenantId, ticketId, "ticket.priority_changed", actor, now, {
          from: ticket.priority,
          to: update.priority satisfies TicketPriority,
        }),
      );
    }

    if (update.status !== undefined && update.status !== ticket.status) {
      const problem = statusProblem(ticket.status, update.status, ticket, this.rules(now));
      if (problem) throw problem;
      set.status = update.status;
      if (update.status === "solved") set.solvedAt = now;
      events.push(
        this.event(tenantId, ticketId, "ticket.status_changed", actor, now, {
          from: ticket.status,
          to: update.status,
          reason: ticket.status === "solved" && update.status === "open" ? "reopened_by_agent" : "agent_changed",
        }),
      );
    }

    // Nothing differs from the current ticket: no new version, no history.
    if (events.length === 0) return ticket;

    // SLA: a new priority takes that priority's current targets, then a status change moves the clocks.
    let slaTicket = ticket;
    if (set.priority !== undefined) {
      const outcome = await this.sla.applyTicketChange(slaTicket, { kind: "priority", priority: set.priority }, now, actor, "command", session);
      if (outcome) {
        Object.assign(set, outcome.set);
        events.push(...outcome.events);
        slaTicket = { ...slaTicket, ...outcome.set };
      }
    }
    if (set.status !== undefined) {
      const changes: SlaChange[] = [{ kind: "status", from: ticket.status, to: set.status }];
      const outcome = await this.sla.applyTicketChange(slaTicket, { kind: "clocks", changes }, now, actor, "command", session);
      if (outcome) {
        Object.assign(set, outcome.set);
        events.push(...outcome.events);
      }
    }

    set.updatedAt = now;
    const updated = await this.store.tickets.findOneAndUpdate(
      { tenantId, _id: ticketId, version: expectedVersion },
      { $inc: { version: 1 }, $set: set },
      { returnDocument: "after", session },
    );
    if (!updated) throw new StaleVersion();

    await this.store.events.insertMany(events, { session });
    await this.store.outbox.insertOne(
      {
        _id: new ObjectId(),
        tenantId,
        type: "ticket.updated",
        aggregateId: ticketId,
        payload: {
          version: updated.version,
          status: updated.status,
          changed: [...new Set(events.map((e) => e.type))],
        },
        createdAt: now,
        publishedAt: null,
      },
      { session },
    );
    return updated;
  }

  private event(
    tenantId: ObjectId,
    ticketId: ObjectId,
    type: TicketEventDoc["type"],
    actor: EventActor,
    at: Date,
    payload: Record<string, unknown>,
  ): TicketEventDoc {
    return { _id: new ObjectId(), tenantId, ticketId, type, actor, at, payload };
  }

  /** The message an earlier request with this key wrote; 409 when the key now carries another command. */
  private async findReplay(auth: TenantAuthContext, idempotencyKey: string, requestHash: string): Promise<MessageDoc | null> {
    const earlier = await this.store.messages.findOne({
      tenantId: auth.tenant.id,
      authorUserId: auth.user._id,
      idempotencyKey,
    });
    if (!earlier) return null;
    if (earlier.requestHash !== requestHash) {
      throw new ApiError(
        HttpStatus.CONFLICT,
        "idempotency_key_reused",
        "This Idempotency-Key was already used for a different message",
      );
    }
    return earlier;
  }

  private async replayed(auth: TenantAuthContext, message: MessageDoc, now: Date): Promise<CommandOutcome<TicketReplyResult>> {
    const ticket = await this.store.tickets.findOne({ tenantId: auth.tenant.id, _id: message.ticketId });
    if (!ticket) throw new Error(`message ${message._id.toHexString()} points at a missing ticket`);
    return {
      status: HttpStatus.OK,
      replayed: true,
      ticket,
      body: { replayed: true, message: toTicketMessage(message), ticket: await this.detail(auth.tenant.id, ticket, now) },
    };
  }

  /** The ticket as `GET /api/v1/tickets/{id}` shows it, for commands outside this service. */
  detailOf(tenantId: ObjectId, ticket: TicketDoc, now = new Date()): Promise<TicketDetail> {
    return this.detail(tenantId, ticket, now);
  }

  private async detail(tenantId: ObjectId, ticket: TicketDoc, now: Date): Promise<TicketDetail> {
    const customer = await this.store.customers.findOne({ tenantId, _id: ticket.customerId });
    if (!customer) throw new Error(`ticket ${ticket._id.toHexString()} references a missing customer`);
    return toTicketDetail(ticket, customer, this.rules(now));
  }

  /** 409 with the current ticket and its latest messages, so the agent can review before resending. */
  private async versionConflict(tenantId: ObjectId, ticketId: ObjectId, now: Date): Promise<ApiError> {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId });
    if (!ticket) return ApiError.notFound("Ticket");
    const recent = await this.store.messages
      .find({ tenantId, ticketId }, { sort: { occurredAt: -1, _id: -1 }, limit: CONFLICT_MESSAGES })
      .toArray();
    const latest: VersionConflictLatest = {
      ticket: await this.detail(tenantId, ticket, now),
      messages: recent.reverse().map(toTicketMessage),
    };
    return new ApiError(
      HttpStatus.CONFLICT,
      "version_conflict",
      "The ticket changed since you opened it; review the latest messages and try again",
      undefined,
      { latest },
    );
  }
}

function sameId(a: ObjectId | null, b: ObjectId | null): boolean {
  return a === null || b === null ? a === b : a.equals(b);
}
