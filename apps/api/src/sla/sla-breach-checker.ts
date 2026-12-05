import { Inject, Injectable, Logger } from "@nestjs/common";
import { type ClientSession, type Db, MongoClient, MongoServerError, ObjectId } from "mongodb";
import { MONGO_CLIENT, MONGO_DB } from "../database/database.module";
import { Collections, type TenantDoc } from "../database/documents";
import { TicketStore } from "../tickets/ticket-store";
import { SlaService } from "./sla.service";

const DUPLICATE_KEY = 11000;
/** Tickets looked at per workspace and run; the next run picks up the rest. */
export const BREACH_CHECK_BATCH = 500;

const TRANSACTION_OPTIONS = {
  readPreference: "primary",
  readConcern: { level: "snapshot" },
  writeConcern: { w: "majority" },
} as const;

export interface BreachCheckResult {
  /** Tickets whose next SLA check time had come. */
  checked: number;
  /** Breaches recorded by this run. */
  breaches: number;
}

/** A ticket changed after it was read; the command that changed it already handled its SLA. */
class TicketMoved extends Error {}

/**
 * Finds tickets whose earliest open SLA due time has passed and records each
 * missed target once: the `sla_breaches` row (unique per ticket and target),
 * the `sla.breached` ticket event and an outbox entry are written with the
 * ticket's breach marker in one transaction. Runs from the BullMQ job, but is
 * safe to run from anywhere, any number of times, concurrently.
 *
 * Recording a breach does not bump the ticket's `version`: the API
 * representation (clocks and due times) does not change, so open tabs keep a
 * valid `ETag`.
 */
@Injectable()
export class SlaBreachChecker {
  private readonly logger = new Logger("SlaBreachCheck");

  constructor(
    @Inject(MONGO_CLIENT) private readonly client: MongoClient,
    @Inject(MONGO_DB) private readonly db: Db,
    private readonly store: TicketStore,
    private readonly sla: SlaService,
  ) {}

  async runOnce(now = new Date(), batch = BREACH_CHECK_BATCH): Promise<BreachCheckResult> {
    const result: BreachCheckResult = { checked: 0, breaches: 0 };
    // Workspaces are the one collection read without a tenant scope: they are the scopes.
    const tenants = await this.db
      .collection<TenantDoc>(Collections.tenants)
      .find({}, { projection: { _id: 1 }, sort: { _id: 1 } })
      .toArray();
    for (const tenant of tenants) {
      const due = await this.store.tickets
        .find(
          { tenantId: tenant._id, slaNextCheckAt: { $lte: now } },
          { projection: { _id: 1 }, sort: { slaNextCheckAt: 1, _id: 1 }, limit: batch },
        )
        .toArray();
      for (const { _id } of due) {
        result.checked += 1;
        result.breaches += await this.checkTicket(tenant._id, _id, now);
      }
    }
    if (result.breaches > 0) this.logger.log(`recorded ${result.breaches} SLA breach(es) on ${result.checked} ticket(s)`);
    return result;
  }

  /** Breaches recorded for one ticket (0 when another check or a command got there first). */
  async checkTicket(tenantId: ObjectId, ticketId: ObjectId, now: Date): Promise<number> {
    const session = this.client.startSession();
    try {
      return await session.withTransaction((s) => this.checkInTransaction(tenantId, ticketId, now, s), TRANSACTION_OPTIONS);
    } catch (error) {
      if (error instanceof TicketMoved) return 0;
      // A concurrent check recorded the same breach first; the unique index refused ours.
      if (error instanceof MongoServerError && error.code === DUPLICATE_KEY) return 0;
      throw error;
    } finally {
      await session.endSession();
    }
  }

  private async checkInTransaction(tenantId: ObjectId, ticketId: ObjectId, now: Date, session: ClientSession): Promise<number> {
    const ticket = await this.store.tickets.findOne({ tenantId, _id: ticketId }, { session });
    if (!ticket?.sla || !ticket.slaNextCheckAt || ticket.slaNextCheckAt.getTime() > now.getTime()) return 0;

    const outcome = await this.sla.applyTicketChange(ticket, { kind: "clocks", changes: [] }, now, { type: "system" }, "job", session);
    // No usable calendar: stop looking at this ticket until a command touches it again.
    const set = outcome?.set ?? { slaNextCheckAt: null };
    const updated = await this.store.tickets.updateOne(
      { tenantId, _id: ticketId, version: ticket.version },
      { $set: set },
      { session },
    );
    if (updated.matchedCount === 0) throw new TicketMoved();
    if (!outcome || outcome.breaches.length === 0) return 0;

    await this.store.events.insertMany(outcome.events, { session });
    await this.store.outbox.insertMany(
      outcome.breaches.map((breach) => ({
        _id: new ObjectId(),
        tenantId,
        type: "sla.breached" as const,
        aggregateId: ticketId,
        payload: { breachId: breach._id, target: breach.target, breachedAt: breach.breachedAt, version: ticket.version },
        createdAt: now,
        publishedAt: null,
      })),
      { session },
    );
    return outcome.breaches.length;
  }
}
