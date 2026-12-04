import { HttpStatus, Inject, Injectable, Logger } from "@nestjs/common";
import {
  TicketPrioritySchema,
  type SlaCalendarInput,
  type SlaPolicyInput,
  type TicketPriority,
} from "@helpharbor/contracts";
import { calendarIssues, InvalidCalendarError, SlaHorizonError } from "@helpharbor/sla-engine";
import { type ClientSession, type Db, MongoServerError, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { MONGO_DB } from "../database/database.module";
import { Collections, type SlaCalendarDoc, type SlaPolicyDoc, type TicketSlaDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ApiError } from "../http/api-error";
import { normalizeCalendar, sameCalendar, ticketSlaTerms, toSlaCalendar, toSlaPolicy } from "./sla-terms";

const DUPLICATE_KEY = 11000;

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

  constructor(@Inject(MONGO_DB) db: Db) {
    this.calendars = new TenantScopedCollection(db.collection<SlaCalendarDoc>(Collections.slaCalendars));
    this.policies = new TenantScopedCollection(db.collection<SlaPolicyDoc>(Collections.slaPolicies));
  }

  currentCalendar(tenantId: ObjectId, session?: ClientSession): Promise<SlaCalendarDoc | null> {
    return this.calendars.findOne({ tenantId }, { sort: { version: -1 }, session });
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
