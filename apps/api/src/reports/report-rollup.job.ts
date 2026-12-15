import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { ReportRollups } from "./report-rollups";

export const REPORT_ROLLUP_QUEUE = "report-rollup";
export const REPORT_ROLLUP_SCHEDULER_ID = "report-rollup";

/**
 * Runs `ReportRollups.runOnce` every `REPORT_ROLLUP_INTERVAL_SECONDS` through
 * a BullMQ job scheduler (one tick goes to one worker; a duplicate run is
 * harmless anyway). Redis being down never blocks startup.
 */
@Injectable()
export class ReportRollupJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("ReportRollupJob");
  private queue: Queue | null = null;
  private worker: Worker | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly rollups: ReportRollups,
  ) {}

  onApplicationBootstrap(): void {
    const seconds = this.config.REPORT_ROLLUP_INTERVAL_SECONDS;
    if (seconds === 0) {
      this.logger.log("daily report rollups disabled (REPORT_ROLLUP_INTERVAL_SECONDS=0)");
      return;
    }
    const connection = redisConnectionOptions(this.config.REDIS_URL);
    this.queue = new Queue(REPORT_ROLLUP_QUEUE, { connection });
    this.queue.on("error", (error) => this.logger.warn(`queue: ${error.message}`));
    this.worker = new Worker(REPORT_ROLLUP_QUEUE, () => this.rollups.runOnce(new Date()), { connection, concurrency: 1 });
    this.worker.on("error", (error) => this.logger.warn(`worker: ${error.message}`));
    this.worker.on("failed", (job, error) => this.logger.error(`report rollup ${job?.id ?? "?"} failed: ${error.message}`));
    this.queue
      .upsertJobScheduler(REPORT_ROLLUP_SCHEDULER_ID, { every: seconds * 1000 }, { name: "rollup", opts: { removeOnComplete: 100, removeOnFail: 500 } })
      .then(() => this.logger.log(`daily report rollups every ${seconds} s (last ${this.config.REPORT_ROLLUP_LOOKBACK_DAYS} days)`))
      .catch((error: Error) => this.logger.error(`could not schedule the report rollups: ${error.message}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
