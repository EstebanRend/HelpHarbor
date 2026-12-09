import { Injectable, Logger } from "@nestjs/common";
import { MongoNetworkError, MongoServerSelectionError, type ObjectId } from "mongodb";
import type { JobKind } from "@helpharbor/contracts";
import { ApiError } from "../http/api-error";
import { JobRunStore } from "./job-run.store";

/**
 * Thrown by a job body for a failure worth another attempt (a model outage,
 * a timeout, a malformed model answer). Only the code is kept.
 */
export class RetryableJobError extends Error {
  constructor(readonly code: string) {
    super(`retryable job failure: ${code}`);
    this.name = "RetryableJobError";
  }
}

/**
 * The code recorded for an error, and whether another attempt could help.
 * Messages are never kept: they may quote the data the job was reading.
 */
export function classifyJobError(error: unknown): { code: string; retryable: boolean } {
  if (error instanceof RetryableJobError) return { code: error.code, retryable: true };
  if (error instanceof ApiError) return { code: error.code, retryable: error.getStatus() >= 500 };
  if (error instanceof MongoNetworkError || error instanceof MongoServerSelectionError) {
    return { code: "database_unavailable", retryable: true };
  }
  return { code: "internal_error", retryable: true };
}

/** Wait before the attempt after `attempt` — the same exponential curve BullMQ applies. */
export function backoffDelayMs(baseMs: number, attempt: number): number {
  return Math.round(baseMs * 2 ** (attempt - 1));
}

export interface AttemptSpec {
  tenantId: ObjectId;
  jobId: string;
  kind: JobKind;
  /** 1 for the first attempt. */
  attempt: number;
  maxAttempts: number;
  backoffMs: number;
  /** The job body. `finalAttempt` lets it store a fallback result instead of asking for a retry. */
  work: (context: { finalAttempt: boolean }) => Promise<unknown>;
  /** Called once when the job is dead-lettered, to leave its record in a state people can see. */
  onDeadLetter: (errorCode: string) => Promise<void>;
}

export type AttemptResult =
  | { outcome: "completed" }
  | { outcome: "retrying"; errorCode: string; delayMs: number }
  | { outcome: "dead_letter"; errorCode: string };

/**
 * Runs one attempt of a tracked job and records it: the attempt in the job's
 * history, its state (`completed`, `retrying` with the next attempt's time,
 * or `dead_letter`), and one structured log line. The caller (the BullMQ
 * worker, or the inline loop) decides how to wait for the next attempt.
 */
@Injectable()
export class JobRunner {
  private readonly logger = new Logger("Jobs");

  constructor(
    private readonly runs: JobRunStore,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async attempt(spec: AttemptSpec): Promise<AttemptResult> {
    const { tenantId, jobId, attempt, maxAttempts } = spec;
    const finalAttempt = attempt >= maxAttempts;
    const startedAt = this.clock();
    const started = performance.now();
    await this.runs.started(tenantId, jobId, attempt, startedAt);

    let result: AttemptResult;
    let errorName: string | null = null;
    try {
      await spec.work({ finalAttempt });
      result = { outcome: "completed" };
    } catch (error) {
      const { code, retryable } = classifyJobError(error);
      errorName = error instanceof Error ? error.name : typeof error;
      result =
        retryable && !finalAttempt
          ? { outcome: "retrying", errorCode: code, delayMs: backoffDelayMs(spec.backoffMs, attempt) }
          : { outcome: "dead_letter", errorCode: code };
    }

    const durationMs = Math.round(performance.now() - started);
    const finishedAt = this.clock();
    const errorCode = result.outcome === "completed" ? null : result.errorCode;
    if (result.outcome === "dead_letter") {
      try {
        await spec.onDeadLetter(result.errorCode);
      } catch (error) {
        this.logger.error({ msg: "dead-letter hook failed", event: "job.dead_letter_hook_failed", jobId, errorName: error instanceof Error ? error.name : typeof error });
      }
    }
    await this.runs.finished(
      tenantId,
      jobId,
      { attempt, startedAt, finishedAt, durationMs, outcome: result.outcome === "completed" ? "completed" : "failed", errorCode },
      result.outcome === "completed"
        ? { state: "completed" }
        : result.outcome === "retrying"
          ? { state: "retrying", errorCode: result.errorCode, nextAttemptAt: new Date(finishedAt.getTime() + result.delayMs) }
          : { state: "dead_letter", errorCode: result.errorCode },
    );

    const line = {
      msg: `job ${result.outcome}`,
      event: "job.attempt",
      kind: spec.kind,
      jobId,
      tenantId: tenantId.toHexString(),
      attempt,
      maxAttempts,
      outcome: result.outcome,
      errorCode,
      ...(errorName ? { errorName } : {}),
      durationMs,
      ...(result.outcome === "retrying" ? { retryInMs: result.delayMs } : {}),
    };
    if (result.outcome === "completed") this.logger.log(line);
    else if (result.outcome === "retrying") this.logger.warn(line);
    else this.logger.error(line);
    return result;
  }
}
