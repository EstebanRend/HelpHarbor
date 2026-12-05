import { Queue } from "bullmq";
import type { AppConfig } from "../config/env";
import type { SlaBreachChecker } from "./sla-breach-checker";
import { redisConnectionOptions, SLA_BREACH_QUEUE, SlaBreachJob } from "./sla-breach.job";

describe("redisConnectionOptions", () => {
  it("reads host, port, credentials, database and TLS from the URL", () => {
    expect(redisConnectionOptions("redis://localhost:6379")).toEqual({ host: "localhost", port: 6379, maxRetriesPerRequest: null });
    expect(redisConnectionOptions("rediss://worker:p%40ss@cache.internal:6380/2")).toEqual({
      host: "cache.internal",
      port: 6380,
      username: "worker",
      password: "p@ss",
      db: 2,
      tls: {},
      maxRetriesPerRequest: null,
    });
    expect(redisConnectionOptions("redis://cache")).toMatchObject({ host: "cache", port: 6379 });
  });
});

describe("SlaBreachJob", () => {
  const config = (seconds: number, url = "redis://127.0.0.1:1") =>
    ({ SLA_BREACH_CHECK_SECONDS: seconds, REDIS_URL: url }) as unknown as AppConfig;

  it("does nothing (and never touches Redis) when the interval is 0", async () => {
    const runOnce = jest.fn();
    const job = new SlaBreachJob(config(0), { runOnce } as unknown as SlaBreachChecker);
    job.onApplicationBootstrap();
    await job.onApplicationShutdown();
    expect(runOnce).not.toHaveBeenCalled();
  });

  // Needs a Redis server, e.g. HELPHARBOR_TEST_REDIS_URL=redis://localhost:6379/15 (the database is flushed).
  const redisUrl = process.env.HELPHARBOR_TEST_REDIS_URL;
  (redisUrl ? it : it.skip)("runs the checker on every tick of the BullMQ job scheduler", async () => {
    const cleanup = new Queue(SLA_BREACH_QUEUE, { connection: redisConnectionOptions(redisUrl!) });
    await cleanup.obliterate({ force: true });
    let calls = 0;
    const runOnce = jest.fn(async () => {
      calls += 1;
      return { checked: 0, breaches: 0 };
    });
    const job = new SlaBreachJob(config(1, redisUrl), { runOnce } as unknown as SlaBreachChecker);
    job.onApplicationBootstrap();
    const deadline = Date.now() + 10_000;
    while (calls < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await job.onApplicationShutdown();
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(await cleanup.getJobSchedulersCount()).toBe(1);
    await cleanup.obliterate({ force: true });
    await cleanup.close();
  });
});
