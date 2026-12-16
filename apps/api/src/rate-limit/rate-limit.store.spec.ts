import Redis from "ioredis";
import { MemoryRateLimitStore, type RateLimitStore, RedisRateLimitStore } from "./rate-limit.store";
import { RateLimiter, msUntilUtcMidnight } from "./rate-limiter";

const REDIS_URL = process.env.HELPHARBOR_TEST_REDIS_URL;

function storeContract(name: string, make: () => { store: RateLimitStore; advance: (ms: number) => Promise<void> }) {
  describe(name, () => {
    let store: RateLimitStore;
    let advance: (ms: number) => Promise<void>;
    const key = () => `spec:${expect.getState().currentTestName}:${Math.random()}`;

    beforeEach(() => {
      ({ store, advance } = make());
    });
    afterEach(() => store.close());

    it("counts hits in one window and starts again when it ends", async () => {
      const k = key();
      expect(await store.peek(k)).toBeNull();
      expect((await store.hit(k, 300)).count).toBe(1);
      const second = await store.hit(k, 300);
      expect(second.count).toBe(2);
      expect(second.resetMs).toBeGreaterThan(0);
      expect(second.resetMs).toBeLessThanOrEqual(300);
      expect((await store.peek(k))?.count).toBe(2);
      await advance(350);
      expect(await store.peek(k)).toBeNull();
      expect((await store.hit(k, 300)).count).toBe(1);
    });

    it("keeps keys apart", async () => {
      const [a, b] = [key(), key()];
      await store.hit(a, 10_000);
      await store.hit(a, 10_000);
      expect((await store.hit(b, 10_000)).count).toBe(1);
    });
  });
}

describe("rate limit stores", () => {
  let now = 0;
  storeContract("memory", () => ({
    store: new MemoryRateLimitStore(() => now),
    advance: async (ms) => {
      now += ms;
    },
  }));

  (REDIS_URL ? storeContract : describe.skip)("redis", () => ({
    store: new RedisRateLimitStore(new Redis(REDIS_URL!)),
    advance: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }));
});

describe("RateLimiter", () => {
  const rule = { key: "k", limit: 2, windowMs: 60_000, code: "rate_limited", message: "slow down" };

  it("refuses past the limit with Retry-After and lets requests through when the store fails", async () => {
    const limiter = new RateLimiter(new MemoryRateLimitStore(() => 0));
    const headers: Record<string, string> = {};
    const response = { setHeader: (name: string, value: string) => (headers[name] = value) } as never;
    await limiter.consume([rule], response);
    await limiter.consume([rule], response);
    await expect(limiter.consume([rule], response)).rejects.toMatchObject({ code: "rate_limited", extra: { retryAfterSeconds: 60 } });
    expect(headers["Retry-After"]).toBe("60");

    const broken: RateLimitStore = { hit: () => Promise.reject(new Error("ECONNREFUSED")), peek: () => Promise.reject(new Error("x")), close: async () => undefined };
    const open = new RateLimiter(broken);
    await expect(open.consume([{ ...rule, limit: 1 }, { ...rule, limit: 1 }])).resolves.toBeUndefined();
    await expect(open.check(rule)).resolves.toBeUndefined();
  });

  it("does nothing for a limit of 0", async () => {
    const store = new MemoryRateLimitStore(() => 0);
    const limiter = new RateLimiter(store);
    for (let i = 0; i < 5; i += 1) await limiter.consume([{ ...rule, limit: 0 }]);
    expect(await store.peek("k")).toBeNull();
  });

  it("measures daily windows to the next UTC midnight", () => {
    expect(msUntilUtcMidnight(new Date("2026-12-16T23:59:59.000Z"))).toBe(1000);
    expect(msUntilUtcMidnight(new Date("2026-12-31T00:00:00.000Z"))).toBe(86_400_000);
  });
});
