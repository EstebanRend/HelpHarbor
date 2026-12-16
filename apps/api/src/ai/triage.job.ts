import {
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  type OnModuleInit,
} from "@nestjs/common";
import { type Job, Queue, UnrecoverableError, Worker } from "bullmq";
import { ObjectId } from "mongodb";
import { APP_CONFIG, type AppConfig } from "../config/env";
import type { JobRunDoc, TriageSuggestionDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import { JobRetryRegistry } from "../jobs/job-retry.registry";
import { JobRunStore } from "../jobs/job-run.store";
import { type AttemptResult, JobRunner } from "../jobs/job-runner";
import { currentLogContext, currentTraceparent, withLogContext } from "../logging/request-context";
import { startSpan } from "../tracing/trace-context";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { TriageService } from "./triage.service";

export const TRIAGE_QUEUE = "ai-triage";

export interface TriageJobData {
  tenantId: string;
  suggestionId: string;
  /** Request that queued the job, carried into the worker's log lines. */
  requestId?: string | null;
  /** Span of the request that queued the job; the worker's span is its child. */
  traceparent?: string | null;
}

/**
 * Runs triage outside the request. With `AI_TRIAGE_QUEUE=bullmq` each queued
 * suggestion becomes a BullMQ job (job ID = suggestion's `jobId`, so a second
 * enqueue of the same suggestion is a no-op) with `JOB_MAX_ATTEMPTS` attempts
 * and exponential backoff from `JOB_BACKOFF_MS`, handled by a worker in every
 * API instance; `inline` runs the attempts back to back before answering, for
 * tests and single-process demos. Every attempt is recorded in `job_runs`
 * (`GET /api/v1/jobs/:jobId`); a job that runs out of attempts on an
 * unexpected error is dead-lettered and its suggestion fails with
 * `job_failed`. `TriageService.run` only completes `queued` suggestions, so a
 * job delivered twice stores one result.
 */
@Injectable()
export class TriageJobs implements OnModuleInit, OnApplicationBootstrap, OnApplicationShutdown {
  private readonly logger = new Logger("TriageJobs");
  private queue: Queue<TriageJobData> | null = null;
  private worker: Worker<TriageJobData> | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly triage: TriageService,
    private readonly runs: JobRunStore,
    private readonly runner: JobRunner,
    private readonly retries: JobRetryRegistry,
  ) {}

  onModuleInit(): void {
    this.retries.register("ai.triage", (run) => this.retryDeadLettered(run));
  }

  onApplicationBootstrap(): void {
    if (this.config.AI_TRIAGE_QUEUE !== "bullmq") return;
    const connection = redisConnectionOptions(this.config.REDIS_URL);
    this.queue = new Queue<TriageJobData>(TRIAGE_QUEUE, { connection });
    this.queue.on("error", (error) => this.logger.warn({ msg: "triage queue error", event: "queue.error", errorName: error.name }));
    this.worker = new Worker<TriageJobData>(TRIAGE_QUEUE, (job) => this.process(job), { connection, concurrency: 4 });
    this.worker.on("error", (error) => this.logger.warn({ msg: "triage worker error", event: "worker.error", errorName: error.name }));
  }

  /** Starts the suggestion's job; returns the suggestion as it is after dispatching (final when inline). */
  async dispatch(doc: TriageSuggestionDoc): Promise<TriageSuggestionDoc> {
    const run = await this.runs.enqueue({
      jobId: doc.jobId,
      tenantId: doc.tenantId,
      kind: "ai.triage",
      subject: { type: "ticket", id: doc.ticketId },
      resourceId: doc._id,
      maxAttempts: this.config.JOB_MAX_ATTEMPTS,
      requestId: currentLogContext()?.requestId ?? null,
    });
    if (this.config.AI_TRIAGE_QUEUE === "inline") {
      await this.runInline(run);
      return this.triage.get(doc.tenantId, doc._id);
    }
    try {
      await this.enqueue(run);
    } catch (error) {
      this.logger.error({ msg: "could not enqueue triage job", event: "job.enqueue_failed", jobId: doc.jobId, errorName: error instanceof Error ? error.name : typeof error });
      await this.triage.discardQueued(doc);
      await this.runs.discard(doc.tenantId, doc.jobId);
      throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "queue_unavailable", "Triage is unavailable right now; try again shortly");
    }
    return doc;
  }

  /** Registered retry handler: requeues the `job_failed` suggestion, then runs the job again. */
  private async retryDeadLettered(run: JobRunDoc): Promise<void> {
    await this.triage.requeueJobFailed(run.tenantId, run.resourceId);
    try {
      if (this.config.AI_TRIAGE_QUEUE === "inline") {
        await this.runInline(run);
        return;
      }
      // The failed BullMQ job still holds its ID; remove it so the ID can be queued again.
      if (!this.queue) throw new Error("triage queue not started");
      const old = await this.queue.getJob(run.jobId);
      await old?.remove();
      await this.enqueue(run);
    } catch (error) {
      await this.triage.markJobFailed(run.tenantId, run.resourceId);
      throw error instanceof ApiError
        ? error
        : new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "queue_unavailable", "The job could not be queued; try again shortly");
    }
  }

  private async enqueue(run: JobRunDoc): Promise<void> {
    if (!this.queue) throw new Error("triage queue not started");
    await this.queue.add(
      "triage",
      { tenantId: run.tenantId.toHexString(), suggestionId: run.resourceId.toHexString(), requestId: run.requestId, traceparent: currentTraceparent() },
      {
        jobId: run.jobId,
        attempts: run.maxAttempts,
        backoff: { type: "exponential", delay: this.config.JOB_BACKOFF_MS },
        removeOnComplete: 1000,
        removeOnFail: 5000,
      },
    );
  }

  /** Attempts back to back without waiting: inline jobs are for tests and single-process demos. */
  private async runInline(run: JobRunDoc): Promise<void> {
    await withLogContext({ jobId: run.jobId }, async () => {
      for (let attempt = 1; ; attempt += 1) {
        const result = await this.attempt(run.tenantId, run.resourceId, run.jobId, attempt, run.maxAttempts);
        if (result.outcome !== "retrying") return;
      }
    });
  }

  /** BullMQ processor: a retry is a thrown error (BullMQ applies the backoff), a dead letter an unrecoverable one. */
  private async process(job: Job<TriageJobData>): Promise<void> {
    const jobId = job.id ?? "";
    const trace = startSpan(job.data.traceparent);
    await withLogContext({ jobId, trace, ...(job.data.requestId ? { requestId: job.data.requestId } : {}) }, async () => {
      const result = await this.attempt(
        new ObjectId(job.data.tenantId),
        new ObjectId(job.data.suggestionId),
        jobId,
        job.attemptsMade + 1,
        job.opts.attempts ?? 1,
      );
      if (result.outcome === "retrying") throw new Error(`attempt failed: ${result.errorCode}`);
      if (result.outcome === "dead_letter") throw new UnrecoverableError(`dead-lettered: ${result.errorCode}`);
    });
  }

  private attempt(tenantId: ObjectId, suggestionId: ObjectId, jobId: string, attempt: number, maxAttempts: number): Promise<AttemptResult> {
    return this.runner.attempt({
      tenantId,
      jobId,
      kind: "ai.triage",
      attempt,
      maxAttempts,
      backoffMs: this.config.JOB_BACKOFF_MS,
      work: ({ finalAttempt }) => this.triage.run(tenantId, suggestionId, undefined, { retryTransient: !finalAttempt }),
      onDeadLetter: () => this.triage.markJobFailed(tenantId, suggestionId),
    });
  }

  async onApplicationShutdown(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }
}
