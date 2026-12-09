import { HttpStatus } from "@nestjs/common";
import { Queue } from "bullmq";
import { ObjectId } from "mongodb";
import type { AppConfig } from "../config/env";
import type { TriageSuggestionDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import { JobRetryRegistry } from "../jobs/job-retry.registry";
import type { JobRunStore } from "../jobs/job-run.store";
import { JobRunner, RetryableJobError } from "../jobs/job-runner";
import { MemoryJobRunStore } from "../jobs/memory-job-run.store";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { TRIAGE_QUEUE, TriageJobs } from "./triage.job";
import type { TriageService } from "./triage.service";

const suggestion = (): TriageSuggestionDoc => {
  const _id = new ObjectId();
  return { _id, tenantId: new ObjectId(), ticketId: new ObjectId(), jobId: `triage-${_id.toHexString()}`, status: "queued" } as TriageSuggestionDoc;
};

type TriageFake = Partial<Record<"run" | "get" | "discardQueued" | "markJobFailed" | "requeueJobFailed", jest.Mock>>;

describe("TriageJobs", () => {
  const config = (queue: "inline" | "bullmq", url = "redis://127.0.0.1:1", extra: Partial<AppConfig> = {}) =>
    ({ AI_TRIAGE_QUEUE: queue, REDIS_URL: url, JOB_MAX_ATTEMPTS: 3, JOB_BACKOFF_MS: 100, ...extra }) as unknown as AppConfig;

  function setup(queue: "inline" | "bullmq", triage: TriageFake, url?: string, extra: Partial<AppConfig> = {}) {
    const runs = new MemoryJobRunStore();
    const registry = new JobRetryRegistry();
    const jobs = new TriageJobs(
      config(queue, url, extra),
      { get: jest.fn(async () => ({ status: "pending" })), markJobFailed: jest.fn(async () => undefined), ...triage } as unknown as TriageService,
      runs as unknown as JobRunStore,
      new JobRunner(runs as unknown as JobRunStore),
      registry,
    );
    jobs.onModuleInit();
    jobs.onApplicationBootstrap();
    return { jobs, runs, registry };
  }

  it("runs the suggestion inside the request when inline, without Redis, and records the attempt", async () => {
    const doc = suggestion();
    const run = jest.fn(async () => ({ ...doc, status: "pending" as const }));
    const { jobs, runs, registry } = setup("inline", { run });
    await expect(jobs.dispatch(doc)).resolves.toMatchObject({ status: "pending" });
    expect(run).toHaveBeenCalledWith(doc.tenantId, doc._id, undefined, { retryTransient: true });
    expect(runs.docs.get(doc.jobId)).toMatchObject({
      kind: "ai.triage",
      state: "completed",
      attempts: 1,
      maxAttempts: 3,
      resourceId: doc._id,
      subject: { type: "ticket", id: doc.ticketId },
      history: [{ attempt: 1, outcome: "completed", errorCode: null }],
    });
    expect(registry.get("ai.triage")).toBeDefined();
    await jobs.onApplicationShutdown();
  });

  it("retries transient failures and lets only the last attempt store a fallback", async () => {
    const doc = suggestion();
    const run = jest
      .fn()
      .mockRejectedValueOnce(new RetryableJobError("timeout"))
      .mockRejectedValueOnce(new RetryableJobError("model_unavailable"))
      .mockResolvedValueOnce({ ...doc, status: "failed" });
    const { jobs, runs } = setup("inline", { run });
    await jobs.dispatch(doc);
    expect(run.mock.calls.map((call) => call[3])).toEqual([{ retryTransient: true }, { retryTransient: true }, { retryTransient: false }]);
    const stored = runs.docs.get(doc.jobId)!;
    expect(stored).toMatchObject({ state: "completed", attempts: 3, lastError: { code: "model_unavailable", attempt: 2 } });
    expect(stored.history.map((h) => [h.attempt, h.outcome, h.errorCode])).toEqual([
      [1, "failed", "timeout"],
      [2, "failed", "model_unavailable"],
      [3, "completed", null],
    ]);
  });

  it("dead-letters after the last attempt of an unexpected error and fails the suggestion", async () => {
    const doc = suggestion();
    const run = jest.fn().mockRejectedValue(new TypeError("cannot read properties of undefined"));
    const markJobFailed = jest.fn(async () => undefined);
    const { jobs, runs } = setup("inline", { run, markJobFailed });
    await jobs.dispatch(doc);
    expect(run).toHaveBeenCalledTimes(3);
    expect(markJobFailed).toHaveBeenCalledWith(doc.tenantId, doc._id);
    expect(runs.docs.get(doc.jobId)).toMatchObject({ state: "dead_letter", attempts: 3, lastError: { code: "internal_error", attempt: 3 } });
  });

  it("dead-letters at once when retrying cannot help (the ticket is gone)", async () => {
    const doc = suggestion();
    const run = jest.fn().mockRejectedValue(ApiError.notFound("Ticket"));
    const { jobs, runs } = setup("inline", { run });
    await jobs.dispatch(doc);
    expect(run).toHaveBeenCalledTimes(1);
    expect(runs.docs.get(doc.jobId)).toMatchObject({ state: "dead_letter", attempts: 1, lastError: { code: "not_found" } });
  });

  it("drops the queued suggestion and its job record and answers 503 when Redis cannot take the job", async () => {
    const discardQueued = jest.fn(async () => undefined);
    const { jobs, runs } = setup("inline", { discardQueued });
    // Switch to a queue whose Redis refuses the job, without opening a connection that keeps retrying.
    (jobs as unknown as { config: AppConfig }).config = config("bullmq");
    (jobs as unknown as { queue: Pick<Queue, "add" | "close"> }).queue = {
      add: jest.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const doc = suggestion();
    const error = await jobs.dispatch(doc).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("queue_unavailable");
    expect((error as ApiError).getStatus()).toBe(HttpStatus.SERVICE_UNAVAILABLE);
    expect(discardQueued).toHaveBeenCalledWith(doc);
    expect(runs.docs.has(doc.jobId)).toBe(false);
    await jobs.onApplicationShutdown();
  });

  // Needs a Redis server, e.g. HELPHARBOR_TEST_REDIS_URL=redis://localhost:6379/15 (the queue is emptied).
  const redisUrl = process.env.HELPHARBOR_TEST_REDIS_URL;
  const withRedis = redisUrl ? it : it.skip;

  async function until(check: () => boolean, ms = 10_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  }

  async function emptyQueue(): Promise<void> {
    const cleanup = new Queue(TRIAGE_QUEUE, { connection: redisConnectionOptions(redisUrl!) });
    await cleanup.obliterate({ force: true });
    await cleanup.close();
  }

  withRedis("hands each suggestion to a worker once, even when dispatched twice", async () => {
    await emptyQueue();
    const seen: string[] = [];
    const run = jest.fn(async (_tenantId: ObjectId, id: ObjectId) => {
      seen.push(id.toHexString());
      return {} as TriageSuggestionDoc;
    });
    const { jobs } = setup("bullmq", { run }, redisUrl);
    const doc = suggestion();
    await jobs.dispatch(doc);
    await jobs.dispatch(doc);
    await until(() => seen.length >= 1);
    await new Promise((r) => setTimeout(r, 300));
    await jobs.onApplicationShutdown();
    expect(seen).toEqual([doc._id.toHexString()]);
    await emptyQueue();
  });

  withRedis("retries with backoff through BullMQ, dead-letters, and requeues on a manual retry", async () => {
    await emptyQueue();
    const doc = suggestion();
    const run = jest.fn().mockRejectedValueOnce(new RetryableJobError("timeout")).mockRejectedValue(new Error("database is gone"));
    const markJobFailed = jest.fn(async () => undefined);
    const requeueJobFailed = jest.fn(async () => undefined);
    const { jobs, runs, registry } = setup("bullmq", { run, markJobFailed, requeueJobFailed }, redisUrl, { JOB_MAX_ATTEMPTS: 2 } as Partial<AppConfig>);
    await jobs.dispatch(doc);
    await until(() => runs.docs.get(doc.jobId)?.state === "dead_letter");
    const dead = runs.docs.get(doc.jobId)!;
    expect(dead.history.map((h) => [h.attempt, h.errorCode])).toEqual([
      [1, "timeout"],
      [2, "internal_error"],
    ]);
    // The second attempt waited at least the 100 ms backoff.
    expect(dead.history[1]!.startedAt.getTime() - dead.history[0]!.finishedAt.getTime()).toBeGreaterThanOrEqual(90);
    expect(markJobFailed).toHaveBeenCalledTimes(1);

    run.mockReset().mockResolvedValue({} as TriageSuggestionDoc);
    Object.assign(dead, { state: "queued", attempts: 0 });
    await registry.get("ai.triage")!(dead);
    expect(requeueJobFailed).toHaveBeenCalledWith(doc.tenantId, doc._id);
    await until(() => runs.docs.get(doc.jobId)?.state === "completed");
    expect(runs.docs.get(doc.jobId)?.state).toBe("completed");
    await jobs.onApplicationShutdown();
    await emptyQueue();
  });
});
