import { HttpStatus, Inject, Injectable, Logger, type OnApplicationBootstrap, type OnApplicationShutdown } from "@nestjs/common";
import { Queue, Worker } from "bullmq";
import { ObjectId } from "mongodb";
import { APP_CONFIG, type AppConfig } from "../config/env";
import type { TriageSuggestionDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { TriageService } from "./triage.service";

export const TRIAGE_QUEUE = "ai-triage";

interface TriageJobData {
  tenantId: string;
  suggestionId: string;
}

/**
 * Runs triage outside the request. With `AI_TRIAGE_QUEUE=bullmq` each queued
 * suggestion becomes a BullMQ job (job ID = suggestion's `jobId`, so a second
 * enqueue of the same suggestion is a no-op) handled by a worker in every API
 * instance; `inline` runs it before answering, for tests and single-process
 * demos. `TriageService.run` only completes `queued` suggestions, so a job
 * delivered twice stores one result.
 */
@Injectable()
export class TriageJobs implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("TriageJobs");
  private queue: Queue<TriageJobData> | null = null;
  private worker: Worker<TriageJobData> | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly triage: TriageService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.config.AI_TRIAGE_QUEUE !== "bullmq") return;
    const connection = redisConnectionOptions(this.config.REDIS_URL);
    this.queue = new Queue<TriageJobData>(TRIAGE_QUEUE, { connection });
    this.queue.on("error", (error) => this.logger.warn(`queue: ${error.message}`));
    this.worker = new Worker<TriageJobData>(
      TRIAGE_QUEUE,
      async (job) => {
        await this.triage.run(new ObjectId(job.data.tenantId), new ObjectId(job.data.suggestionId));
      },
      { connection, concurrency: 4 },
    );
    this.worker.on("error", (error) => this.logger.warn(`worker: ${error.message}`));
    this.worker.on("failed", (job, error) => this.logger.error(`triage job ${job?.id ?? "?"} failed: ${error.message}`));
  }

  /** Starts the suggestion's job; returns the suggestion as it is after dispatching (final when inline). */
  async dispatch(doc: TriageSuggestionDoc): Promise<TriageSuggestionDoc> {
    if (this.config.AI_TRIAGE_QUEUE === "inline") return this.triage.run(doc.tenantId, doc._id);
    if (!this.queue) throw new Error("triage queue not started");
    try {
      await this.queue.add(
        "triage",
        { tenantId: doc.tenantId.toHexString(), suggestionId: doc._id.toHexString() },
        { jobId: doc.jobId, removeOnComplete: 1000, removeOnFail: 5000 },
      );
    } catch (error) {
      this.logger.error(`could not enqueue ${doc.jobId}: ${error instanceof Error ? error.message : String(error)}`);
      await this.triage.discardQueued(doc);
      throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "queue_unavailable", "Triage is unavailable right now; try again shortly");
    }
    return doc;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
