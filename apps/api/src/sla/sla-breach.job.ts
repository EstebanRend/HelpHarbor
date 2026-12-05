import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { Queue, type RedisOptions, Worker } from "bullmq";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { SlaBreachChecker } from "./sla-breach-checker";

export const SLA_BREACH_QUEUE = "sla-breach-check";
export const SLA_BREACH_SCHEDULER_ID = "sla-breach-check";

/** ioredis options from a `redis://` or `rediss://` URL (user, password, database number, TLS). */
export function redisConnectionOptions(url: string): RedisOptions {
  const parsed = new URL(url);
  const db = parsed.pathname.replace(/^\//, "");
  return {
    host: parsed.hostname,
    port: parsed.port ? Number(parsed.port) : 6379,
    ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
    ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
    ...(db ? { db: Number(db) } : {}),
    ...(parsed.protocol === "rediss:" ? { tls: {} } : {}),
    // Required by BullMQ workers: blocking commands must wait for Redis instead of failing.
    maxRetriesPerRequest: null,
  };
}

/**
 * Runs `SlaBreachChecker` every `SLA_BREACH_CHECK_SECONDS` through a BullMQ
 * job scheduler. Every API instance upserts the same scheduler and runs a
 * worker; BullMQ hands each tick to one worker, and the checker itself is
 * safe to run concurrently, so a breach is still recorded exactly once.
 * Redis being down never blocks startup: errors are logged and retried.
 */
@Injectable()
export class SlaBreachJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("SlaBreachJob");
  private queue: Queue | null = null;
  private worker: Worker | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly checker: SlaBreachChecker,
  ) {}

  onApplicationBootstrap(): void {
    const seconds = this.config.SLA_BREACH_CHECK_SECONDS;
    if (seconds === 0) {
      this.logger.log("SLA breach check disabled (SLA_BREACH_CHECK_SECONDS=0)");
      return;
    }
    const connection = redisConnectionOptions(this.config.REDIS_URL);
    this.queue = new Queue(SLA_BREACH_QUEUE, { connection });
    this.queue.on("error", (error) => this.logger.warn(`queue: ${error.message}`));
    this.worker = new Worker(SLA_BREACH_QUEUE, () => this.checker.runOnce(new Date()), { connection, concurrency: 1 });
    this.worker.on("error", (error) => this.logger.warn(`worker: ${error.message}`));
    this.worker.on("failed", (job, error) => this.logger.error(`breach check ${job?.id ?? "?"} failed: ${error.message}`));
    this.queue
      .upsertJobScheduler(
        SLA_BREACH_SCHEDULER_ID,
        { every: seconds * 1000 },
        { name: "check", opts: { removeOnComplete: 100, removeOnFail: 500 } },
      )
      .then(() => this.logger.log(`SLA breach check every ${seconds} s`))
      .catch((error: Error) => this.logger.error(`could not schedule the SLA breach check: ${error.message}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
