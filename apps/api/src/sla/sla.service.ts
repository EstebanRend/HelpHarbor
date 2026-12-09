import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import {
  TicketPrioritySchema,
  type SlaCalendarInput,
  type SlaPolicyInput,
  type SlaTargetName,
  type TicketPriority,
} from "@helpharbor/contracts";
import { calendarIssues, ClockError, InvalidCalendarError, SlaHorizonError } from "@helpharbor/sla-engine";
import { type ClientSession, type Db, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { MONGO_DB } from "../database/database.module";
import {
  Collections,
  type EventActor,
  type SlaBreachDoc,
  type SlaCalendarDoc,
  type SlaPolicyDoc,
  type TicketDoc,
  type TicketEventDoc,
  type TicketSlaDoc,
} from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { advanceSla, type Breach, type SlaAdvance, type SlaChange, retargetSla } from "./sla-clocks";
import { normalizeCalendar, sameCalendar, ticketSlaTerms, toEngineCalendar, toSlaCalendar, toSlaPolicy } from "./sla-terms";

const DUPLICATE_KEY = 11000;

/** What a ticket change does to its SLA, for the caller to write in the same transaction. */
export interface SlaOutcome {
  set: { sla: TicketSlaDoc; slaNextCheckAt: Date | null };
  /** `sla.retargeted` and `sla.breached` ticket events; already-recorded breaches are left out. */
  events: TicketEventDoc[];
  /** Breaches recorded (inserted) by this change. */
  breaches: SlaBreachDoc[];
}

export type SlaTicketChange = { kind: "clocks"; changes: SlaChange[] } | { kind: "priority"; priority: TicketPriority };

export interface Saved<T> {
  doc: T;
  /** False when the input equalled the current version, so nothing was written. */
  created: boolean;
}

/**
 * Business calendars and SLA policies of a workspace. Both are append-only
 * version histories: a save inserts `current + 1` (the unique index turns a
 * concurrent save into 409 `version_conflict`), and tickets keep the versions
 * they started with, so a change never rewrites existing tickets.
 */
@Injectable()
export class SlaService {
  private readonly logger = new Logger("Sla");
  private readonly calendars: TenantScopedCollection<SlaCalendarDoc>;
  private readonly policies: TenantScopedCollection<SlaPolicyDoc>;
  private readonly breaches: TenantScopedCollection<SlaBreachDoc>;

  constructor(@Inject(MONGO_DB) db: Db) {
    this.breaches = new TenantScopedCollection(db.collection<SlaBreachDoc>(Collections.slaBreaches));
    this.calendars = new TenantScopedCollection(db.collection<SlaCalendarDoc>(Collections.slaCalendars));
    this.policies = new TenantScopedCollection(db.collection<SlaPolicyDoc>(Collections.slaPolicies));
  }

  currentCalendar(tenantId: ObjectId, session?: ClientSession): Promise<SlaCalendarDoc | null> {
    return this.calendars.findOne({ tenantId }, { sort: { version: -1 }, session });
  }

  calendarVersion(tenantId: ObjectId, version: number, session?: ClientSession): Promise<SlaCalendarDoc | null> {
    return this.calendars.findOne({ tenantId, version }, { session });
  }

  currentPolicy(tenantId: ObjectId, priority: TicketPriority, session?: ClientSession): Promise<SlaPolicyDoc | null> {
    return this.policies.findOne({ tenantId, priority }, { sort: { version: -1 }, session });
  }

  /** Current version per priority, in priority order. */
  async currentPolicies(tenantId: ObjectId): Promise<{ priority: TicketPriority; current: SlaPolicyDoc | null }[]> {
    const latest = await this.policies
      .aggregate<{ _id: TicketPriority; doc: SlaPolicyDoc }>([
        { $match: { tenantId } },
        { $sort: { priority: 1, version: -1 } },
        { $group: { _id: "$priority", doc: { $first: "$$ROOT" } } },
      ])
      .toArray();
    const byPriority = new Map(latest.map((row) => [row._id, row.doc]));
    return TicketPrioritySchema.options.map((priority) => ({ priority, current: byPriority.get(priority) ?? null }));
  }

  async saveCalendar(
    auth: TenantAuthContext,
    expectedVersion: number,
    input: SlaCalendarInput,
    now = new Date(),
  ): Promise<Saved<SlaCalendarDoc>> {
    const issues = calendarIssues(input);
    if (issues.length > 0) {
      throw new ApiError(
        HttpStatus.UNPROCESSABLE_ENTITY,
        "invalid_calendar",
        "The business calendar has problems; fix them and save again",
        issues.map((issue) => ({ path: issue.path, message: issue.message })),
        { issues },
      );
    }
    const tenantId = auth.tenant.id;
    const content = normalizeCalendar(input);
    const current = await this.currentCalendar(tenantId);
    if ((current?.version ?? 0) !== expectedVersion) throw this.calendarConflict(current);
    if (current && sameCalendar(current, content)) return { doc: current, created: false };

    const doc: SlaCalendarDoc = {
      _id: new ObjectId(),
      tenantId,
      version: expectedVersion + 1,
      ...content,
      createdBy: auth.user._id,
      createdAt: now,
    };
    try {
      await this.calendars.insertOne(doc);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) {
        throw this.calendarConflict(await this.currentCalendar(tenantId));
      }
      throw error;
    }
    return { doc, created: true };
  }

  async savePolicy(
    auth: TenantAuthContext,
    priority: TicketPriority,
    expectedVersion: number,
    input: SlaPolicyInput,
    now = new Date(),
  ): Promise<Saved<SlaPolicyDoc>> {
    const tenantId = auth.tenant.id;
    const current = await this.currentPolicy(tenantId, priority);
    if ((current?.version ?? 0) !== expectedVersion) throw this.policyConflict(priority, current);
    if (
      current &&
      current.firstResponseMins === input.firstResponseMins &&
      current.resolutionMins === input.resolutionMins
    ) {
      return { doc: current, created: false };
    }

    const doc: SlaPolicyDoc = {
      _id: new ObjectId(),
      tenantId,
      priority,
      version: expectedVersion + 1,
      firstResponseMins: input.firstResponseMins,
      resolutionMins: input.resolutionMins,
      createdBy: auth.user._id,
      createdAt: now,
    };
    try {
      await this.policies.insertOne(doc);
    } catch (error) {
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) {
        throw this.policyConflict(priority, await this.currentPolicy(tenantId, priority));
      }
      throw error;
    }
    return { doc, created: true };
  }

  /**
   * SLA terms for a ticket received now, from the versions current in the
   * caller's transaction. Null when the workspace has no calendar or no policy
   * for the priority. A stored calendar the engine can no longer use (e.g. a
   * time zone removed from the runtime's tz database) must not lose the email,
   * so it is logged and the ticket starts without SLA terms.
   */
  async termsForNewTicket(
    tenantId: ObjectId,
    priority: TicketPriority,
    startedAt: Date,
    session: ClientSession,
  ): Promise<TicketSlaDoc | null> {
    // One operation at a time: a transaction's session must not run commands in parallel.
    const calendar = await this.currentCalendar(tenantId, session);
    const policy = await this.currentPolicy(tenantId, priority, session);
    if (!calendar || !policy) return null;
    try {
      return ticketSlaTerms(calendar, policy, startedAt);
    } catch (error) {
      if (error instanceof InvalidCalendarError || error instanceof SlaHorizonError) {
        this.logger.warn(
          `calendar v${calendar.version} of tenant ${tenantId.toHexString()} unusable (${error.message}); ticket starts without SLA`,
        );
        return null;
      }
      throw error;
    }
  }

  /**
   * The SLA side of a ticket change at `at`, read and written inside the
   * caller's transaction: clocks moved on the ticket's own calendar version,
   * breaches that happened before the change recorded once, and (for a
   * priority change) targets taken from the new priority's current policy.
   * Null when the ticket has no SLA terms or its calendar can no longer be used.
   */
  async applyTicketChange(
    ticket: TicketDoc,
    change: SlaTicketChange,
    at: Date,
    actor: EventActor,
    detectedBy: SlaBreachDoc["detectedBy"],
    session: ClientSession,
  ): Promise<SlaOutcome | null> {
    const sla = ticket.sla;
    if (!sla) return null;
    const calendar = await this.calendarVersion(ticket.tenantId, sla.calendarVersion, session);
    if (!calendar) {
      this.logger.warn(`ticket ${ticket._id.toHexString()} points at missing calendar v${sla.calendarVersion}; SLA unchanged`);
      return null;
    }
    const policy = change.kind === "priority" ? await this.currentPolicy(ticket.tenantId, change.priority, session) : null;
    let advance: SlaAdvance;
    try {
      const engineCalendar = toEngineCalendar(calendar);
      advance = policy
        ? retargetSla(engineCalendar, sla, policy, at)
        : advanceSla(engineCalendar, sla, change.kind === "clocks" ? change.changes : [], at);
    } catch (error) {
      if (error instanceof InvalidCalendarError || error instanceof SlaHorizonError || error instanceof ClockError) {
        this.logger.warn(`SLA of ticket ${ticket._id.toHexString()} unchanged (${error.message})`);
        return null;
      }
      throw error;
    }

    const events: TicketEventDoc[] = [];
    if (policy && (policy.priority !== sla.priority || policy.version !== sla.policyVersion)) {
      events.push({
        _id: new ObjectId(),
        tenantId: ticket.tenantId,
        ticketId: ticket._id,
        type: "sla.retargeted",
        actor,
        at,
        payload: {
          from: sla.priority,
          to: policy.priority,
          fromPolicyVersion: sla.policyVersion,
          toPolicyVersion: policy.version,
          firstResponseMins: policy.firstResponseMins,
          resolutionMins: policy.resolutionMins,
        },
      });
    }
    const recorded = await this.recordBreaches(ticket, sla, advance.breaches, at, detectedBy, session);
    for (const breach of recorded) {
      events.push({
        _id: new ObjectId(),
        tenantId: ticket.tenantId,
        ticketId: ticket._id,
        type: "sla.breached",
        actor: { type: "system" },
        at: breach.breachedAt,
        payload: { to: breach.target, targetMins: breach.targetMins, detectedAt: at, reason: detectedBy },
      });
    }
    return { set: { sla: advance.sla, slaNextCheckAt: advance.nextCheckAt }, events, breaches: recorded };
  }

  /**
   * What a priority change at `at` would do to the ticket's SLA, without
   * writing anything: the terms under the new priority's current policy
   * (business time used so far kept) and the targets that would already be
   * missed. Null when the ticket has no SLA terms, its calendar can no longer
   * be used, or the workspace has no policy for that priority.
   */
  async previewPriorityChange(
    ticket: TicketDoc,
    priority: TicketPriority,
    at: Date,
  ): Promise<{ sla: TicketSlaDoc; breachesNow: SlaTargetName[] } | null> {
    const sla = ticket.sla;
    if (!sla) return null;
    const calendar = await this.calendarVersion(ticket.tenantId, sla.calendarVersion);
    const policy = await this.currentPolicy(ticket.tenantId, priority);
    if (!calendar || !policy) return null;
    try {
      const advance = retargetSla(toEngineCalendar(calendar), sla, policy, at);
      const recorded = await this.breaches
        .find({ tenantId: ticket.tenantId, ticketId: ticket._id }, { projection: { target: 1 } })
        .toArray();
      const known = new Set(recorded.map((row) => row.target));
      const breachesNow = [...new Set(advance.breaches.map((b) => b.target))].filter((target) => !known.has(target));
      return { sla: advance.sla, breachesNow };
    } catch (error) {
      if (error instanceof InvalidCalendarError || error instanceof SlaHorizonError || error instanceof ClockError) return null;
      throw error;
    }
  }

  /** Inserts breach rows not recorded yet; rows already there (e.g. from before clocks were stored) are skipped. */
  private async recordBreaches(
    ticket: TicketDoc,
    terms: TicketSlaDoc,
    breaches: Breach[],
    at: Date,
    detectedBy: SlaBreachDoc["detectedBy"],
    session: ClientSession,
  ): Promise<SlaBreachDoc[]> {
    if (breaches.length === 0) return [];
    const existing = await this.breaches
      .find({ tenantId: ticket.tenantId, ticketId: ticket._id }, { projection: { target: 1 }, session })
      .toArray();
    const known = new Set(existing.map((row) => row.target));
    const docs: SlaBreachDoc[] = breaches
      .filter((breach) => !known.has(breach.target))
      .map((breach) => ({
        _id: new ObjectId(),
        tenantId: ticket.tenantId,
        ticketId: ticket._id,
        target: breach.target,
        priority: terms.priority,
        policyVersion: terms.policyVersion,
        calendarVersion: terms.calendarVersion,
        targetMins: breach.targetMins,
        breachedAt: breach.breachedAt,
        detectedAt: at,
        detectedBy,
      }));
    if (docs.length > 0) await this.breaches.insertMany(docs, { session });
    return docs;
  }

  private calendarConflict(current: SlaCalendarDoc | null): ApiError {
    return new ApiError(
      HttpStatus.CONFLICT,
      "version_conflict",
      "Someone saved the business calendar since you opened it; review the latest version and try again",
      undefined,
      { latest: { calendar: current ? toSlaCalendar(current) : null } },
    );
  }

  private policyConflict(priority: TicketPriority, current: SlaPolicyDoc | null): ApiError {
    return new ApiError(
      HttpStatus.CONFLICT,
      "version_conflict",
      `Someone saved the ${priority} policy since you opened it; review the latest version and try again`,
      undefined,
      { latest: { priority, current: current ? toSlaPolicy(current) : null } },
    );
  }
}
