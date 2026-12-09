import { Queue } from "bullmq";
import { ObjectId } from "mongodb";
import type { AppConfig } from "../config/env";
import type { TriageSuggestionDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { TRIAGE_QUEUE, TriageJobs } from "./triage.job";
import type { TriageService } from "./triage.service";

const suggestion = (): TriageSuggestionDoc => {
  const _id = new ObjectId();
  return { _id, tenantId: new ObjectId(), ticketId: new ObjectId(), jobId: `triage-${_id.toHexString()}`, status: "queued" } as TriageSuggestionDoc;
};

describe("TriageJobs", () => {
  const config = (queue: "inline" | "bullmq", url = "redis://127.0.0.1:1") =>
    ({ AI_TRIAGE_QUEUE: queue, REDIS_URL: url }) as unknown as AppConfig;

  it("runs the suggestion inside the request when inline, without Redis", async () => {
    const doc = suggestion();
    const run = jest.fn(async () => ({ ...doc, status: "pending" as const }));
    const jobs = new TriageJobs(config("inline"), { run } as unknown as TriageService);
    jobs.onApplicationBootstrap();
    await expect(jobs.dispatch(doc)).resolves.toMatchObject({ status: "pending" });
    expect(run).toHaveBeenCalledWith(doc.tenantId, doc._id);
    await jobs.onApplicationShutdown();
  });

  // Needs a Redis server, e.g. HELPHARBOR_TEST_REDIS_URL=redis://localhost:6379/15 (the queue is emptied).
  const redisUrl = process.env.HELPHARBOR_TEST_REDIS_URL;
  (redisUrl ? it : it.skip)("hands each suggestion to a worker once, even when dispatched twice", async () => {
    const cleanup = new Queue(TRIAGE_QUEUE, { connection: redisConnectionOptions(redisUrl!) });
    await cleanup.obliterate({ force: true });
    const seen: string[] = [];
    const run = jest.fn(async (_tenantId: ObjectId, id: ObjectId) => {
      seen.push(id.toHexString());
      return {} as TriageSuggestionDoc;
    });
    const jobs = new TriageJobs(config("bullmq", redisUrl), { run } as unknown as TriageService);
    jobs.onApplicationBootstrap();
    const doc = suggestion();
    await jobs.dispatch(doc);
    await jobs.dispatch(doc);
    const deadline = Date.now() + 10_000;
    while (seen.length < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    await jobs.onApplicationShutdown();
    expect(seen).toEqual([doc._id.toHexString()]);
    await cleanup.obliterate({ force: true });
    await cleanup.close();
  });

  it("drops the queued suggestion and answers 503 when Redis cannot take the job", async () => {
    const discardQueued = jest.fn(async () => undefined);
    const jobs = new TriageJobs(config("bullmq", "redis://127.0.0.1:1"), { discardQueued } as unknown as TriageService);
    // A queue whose Redis refuses the job, without opening a connection that keeps retrying.
    (jobs as unknown as { queue: Pick<Queue, "add" | "close"> }).queue = {
      add: jest.fn().mockRejectedValue(new Error("connect ECONNREFUSED")),
      close: jest.fn().mockResolvedValue(undefined),
    };
    const doc = suggestion();
    const error = await jobs.dispatch(doc).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe("queue_unavailable");
    expect(discardQueued).toHaveBeenCalledWith(doc);
    await jobs.onApplicationShutdown();
  });
});
