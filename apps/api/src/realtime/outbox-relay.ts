import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from "@nestjs/common";
import { LIVE_EVENT_TYPES, type LiveEventType, type TicketLiveEvent } from "@helpharbor/contracts";
import type { Collection, Db } from "mongodb";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import { Collections, type OutboxEventDoc } from "../database/documents";
import { RealtimeGateway } from "./realtime.gateway";

/** Events claimed per pass; a busy outbox is drained by consecutive passes. */
export const RELAY_BATCH_SIZE = 100;
/** A claim older than this is considered abandoned (crashed instance) and taken over. */
export const RELAY_CLAIM_MS = 30_000;

export interface RelayRun {
  published: number;
}

/**
 * Publishes the transactional outbox to sockets.
 *
 * Commands write their outbox entries in the same transaction as the change,
 * so an event exists exactly when its change committed. Each pass claims the
 * oldest unpublished entries one by one (`claimedBy` + `claimedUntil`, so two
 * API instances never publish the same entry at the same time), emits them
 * to their workspace room in `createdAt` order and then sets `publishedAt`.
 *
 * Delivery is at least once: an instance that dies between emitting and
 * marking leaves its claim to expire, and another instance emits those
 * entries again with the same `eventId`. Clients drop repeated ids.
 */
@Injectable()
export class OutboxRelay implements OnApplicationBootstrap {
  private readonly logger = new Logger("OutboxRelay");
  /** Identifies this process's claims; never reused after a restart. */
  readonly owner = `${hostname()}:${process.pid}:${randomBytes(4).toString("hex")}`;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<RelayRun> | null = null;
  private stopped = false;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MONGO_DB) private readonly db: Db,
    private readonly gateway: RealtimeGateway,
  ) {}

  /** Read across workspaces on purpose: the relay serves every tenant, and each event goes to its own room. */
  private get outbox(): Collection<OutboxEventDoc> {
    return this.db.collection<OutboxEventDoc>(Collections.outboxEvents);
  }

  onApplicationBootstrap(): void {
    this.gateway.onBeforeClose(() => this.stop());
    const interval = this.config.REALTIME_RELAY_INTERVAL_MS;
    if (interval === 0) return;
    const tick = () => {
      this.timer = null;
      this.runOnce()
        .catch((error: Error) => this.logger.warn(`relay pass failed: ${error.name}`))
        .finally(() => {
          if (!this.stopped) this.timer = setTimeout(tick, interval);
        });
    };
    this.timer = setTimeout(tick, interval);
    this.logger.log(`publishing outbox events every ${interval} ms`);
  }

  /** Stops polling and waits for a pass in progress, so nothing is emitted after the gateway closed. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }

  /** One pass; concurrent calls in the same process share the pass in progress. */
  runOnce(now: Date = new Date()): Promise<RelayRun> {
    this.running ??= this.pass(now).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(now: Date): Promise<RelayRun> {
    const claimed: OutboxEventDoc[] = [];
    const claimUntil = new Date(now.getTime() + RELAY_CLAIM_MS);
    while (claimed.length < RELAY_BATCH_SIZE) {
      // Uses the `publish_queue` index (publishedAt, createdAt, _id).
      const doc = await this.outbox.findOneAndUpdate(
        {
          publishedAt: null,
          $or: [{ claimedUntil: { $exists: false } }, { claimedUntil: { $lte: now } }],
        },
        { $set: { claimedBy: this.owner, claimedUntil: claimUntil } },
        { sort: { publishedAt: 1, createdAt: 1, _id: 1 }, returnDocument: "after" },
      );
      if (!doc) break;
      claimed.push(doc);
    }
    if (claimed.length === 0) return { published: 0 };

    for (const doc of claimed) {
      const event = toLiveEvent(doc);
      if (event) this.gateway.publish(doc.tenantId.toHexString(), event);
    }

    // Only entries still claimed by this instance; a takeover after a very slow pass keeps its own claim.
    const marked = await this.outbox.updateMany(
      { _id: { $in: claimed.map((doc) => doc._id) }, claimedBy: this.owner, publishedAt: null },
      { $set: { publishedAt: new Date() }, $unset: { claimedBy: "", claimedUntil: "" } },
    );
    return { published: marked.modifiedCount };
  }
}

const KNOWN_TYPES: ReadonlySet<string> = new Set(LIVE_EVENT_TYPES);

/** The notice sent to sockets: ids and the resulting ticket version only, never the payload itself. */
export function toLiveEvent(doc: OutboxEventDoc): TicketLiveEvent | null {
  if (!KNOWN_TYPES.has(doc.type)) return null;
  // `message.created` records the version as `ticketVersion`, the other events as `version`.
  const version = doc.payload.ticketVersion ?? doc.payload.version;
  return {
    eventId: doc._id.toHexString(),
    type: doc.type as LiveEventType,
    ticketId: doc.aggregateId.toHexString(),
    ticketVersion: typeof version === "number" && Number.isInteger(version) && version > 0 ? version : null,
    occurredAt: doc.createdAt.toISOString(),
  };
}
