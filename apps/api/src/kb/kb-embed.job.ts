import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { KbEmbedder } from "./kb-embedder";

export const KB_EMBED_QUEUE = "kb-embed";
export const KB_EMBED_SCHEDULER_ID = "kb-embed";

/**
 * Runs `KbEmbedder.runOnce` every `KB_EMBED_INTERVAL_SECONDS` through a BullMQ
 * job scheduler: chunks articles published before chunking existed and
 * (re-)embeds chunks whose model differs from the configured one, e.g. after
 * `AI_EMBEDDING_MODEL` changed. Publishing embeds its own chunks right away;
 * this sweep catches what that missed.
 */
@Injectable()
export class KbEmbedJob implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("KbEmbedJob");
  private queue: Queue | null = null;
  private worker: Worker | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly embedder: KbEmbedder,
  ) {}

  onApplicationBootstrap(): void {
    const seconds = this.config.KB_EMBED_INTERVAL_SECONDS;
    if (seconds === 0) {
      this.logger.log("KB embedding sweep disabled (KB_EMBED_INTERVAL_SECONDS=0)");
      return;
    }
    const connection = redisConnectionOptions(this.config.REDIS_URL);
    this.queue = new Queue(KB_EMBED_QUEUE, { connection });
    this.queue.on("error", (error) => this.logger.warn(`queue: ${error.message}`));
    this.worker = new Worker(KB_EMBED_QUEUE, () => this.embedder.runOnce(new Date()), { connection, concurrency: 1 });
    this.worker.on("error", (error) => this.logger.warn(`worker: ${error.message}`));
    this.worker.on("failed", (job, error) => this.logger.error(`kb embedding ${job?.id ?? "?"} failed: ${error.message}`));
    this.queue
      .upsertJobScheduler(KB_EMBED_SCHEDULER_ID, { every: seconds * 1000 }, { name: "embed", opts: { removeOnComplete: 100, removeOnFail: 500 } })
      .then(() => this.logger.log(`KB embedding sweep every ${seconds} s (model ${this.embedder.modelId ?? "none"})`))
      .catch((error: Error) => this.logger.error(`could not schedule the KB embedding sweep: ${error.message}`));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
