import { Redis } from "ioredis";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { MemoryPresenceStore, type PresenceEntry, type PresenceStore, mergePresence, parsePresenceEntry } from "./presence";
import { RedisPresenceStore, presenceKey } from "./redis-presence.store";

const T0 = Date.parse("2026-12-08T10:00:00.000Z");
const TTL = 30_000;
const MARTA = "6741a0000000000000000101";
const ANA = "6741a0000000000000000103";
const TENANT = "6741a00000000000000000a1";
const TICKET = "6741a00000000000000000f1";

const entry = (userId: string, displayName: string, activity: PresenceEntry["activity"], since: number, expiresAt = since + TTL): PresenceEntry => ({
  userId,
  displayName,
  activity,
  since,
  expiresAt,
});

describe("mergePresence", () => {
  it("collapses one person's tabs, preferring replying and the earliest start of it", () => {
    const { viewers, expired } = mergePresence(
      [
        ["s1", entry(MARTA, "Marta Ruiz", "viewing", T0)],
        ["s2", entry(MARTA, "Marta Ruiz", "replying", T0 + 5000)],
        ["s3", entry(MARTA, "Marta Ruiz", "replying", T0 + 2000)],
        ["s4", entry(ANA, "Ana Gómez", "viewing", T0 + 1000)],
      ],
      T0 + 6000,
    );
    expect(expired).toEqual([]);
    expect(viewers).toEqual([
      { userId: ANA, displayName: "Ana Gómez", activity: "viewing", since: new Date(T0 + 1000).toISOString() },
      { userId: MARTA, displayName: "Marta Ruiz", activity: "replying", since: new Date(T0 + 2000).toISOString() },
    ]);
  });

  it("drops entries at or past their expiry and reports them", () => {
    const { viewers, expired } = mergePresence(
      [
        ["s2", entry(MARTA, "Marta Ruiz", "replying", T0, T0 + 1000)],
        ["s1", entry(ANA, "Ana Gómez", "viewing", T0, T0 + 1001)],
      ],
      T0 + 1000,
    );
    expect(viewers.map((v) => v.userId)).toEqual([ANA]);
    expect(expired).toEqual(["s2"]);
  });

  it("orders by name, then user id, so every instance sends the same list", () => {
    const other = "6741a0000000000000000999";
    const { viewers } = mergePresence(
      [
        ["a", entry(other, "Ana Gómez", "viewing", T0)],
        ["b", entry(ANA, "Ana Gómez", "viewing", T0)],
      ],
      T0,
    );
    expect(viewers.map((v) => v.userId)).toEqual([ANA, other]);
  });
});

describe("parsePresenceEntry", () => {
  it("reads only complete entries", () => {
    expect(parsePresenceEntry(JSON.stringify(entry(ANA, "Ana", "viewing", T0)))).toEqual(entry(ANA, "Ana", "viewing", T0));
    expect(parsePresenceEntry("{")).toBeNull();
    expect(parsePresenceEntry(JSON.stringify({ ...entry(ANA, "Ana", "viewing", T0), activity: "typing" }))).toBeNull();
    expect(parsePresenceEntry(JSON.stringify({ userId: ANA }))).toBeNull();
  });
});

function storeContract(name: string, make: () => Promise<{ store: PresenceStore; done: () => Promise<void> }>): void {
  describe(name, () => {
    let store: PresenceStore;
    let done: () => Promise<void>;

    beforeEach(async () => {
      ({ store, done } = await make());
    });
    afterEach(async () => {
      await store.close();
      await done();
    });

    const live = (userId: string, displayName: string, activity: PresenceEntry["activity"], now: number) => ({
      userId,
      displayName,
      activity,
      expiresAt: now + TTL,
    });

    it("reports a change for a new entry or a new activity, not for a plain renewal", async () => {
      expect(await store.upsert(TENANT, TICKET, "s1", live(MARTA, "Marta Ruiz", "viewing", T0), T0)).toBe(true);
      expect(await store.upsert(TENANT, TICKET, "s1", live(MARTA, "Marta Ruiz", "viewing", T0 + 10_000), T0 + 10_000)).toBe(false);
      expect(await store.upsert(TENANT, TICKET, "s1", live(MARTA, "Marta Ruiz", "replying", T0 + 20_000), T0 + 20_000)).toBe(true);
      expect(await store.viewers(TENANT, TICKET, T0 + 20_000)).toEqual([
        { userId: MARTA, displayName: "Marta Ruiz", activity: "replying", since: new Date(T0 + 20_000).toISOString() },
      ]);
    });

    it("keeps `since` across renewals of the same activity", async () => {
      await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "viewing", T0), T0);
      await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "viewing", T0 + 10_000), T0 + 10_000);
      const [viewer] = await store.viewers(TENANT, TICKET, T0 + 35_000);
      expect(viewer?.since).toBe(new Date(T0).toISOString());
    });

    it("forgets a socket that stopped sending heartbeats, and a renewal after that counts as new", async () => {
      await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "viewing", T0), T0);
      expect(await store.viewers(TENANT, TICKET, T0 + TTL - 1)).toHaveLength(1);
      expect(await store.viewers(TENANT, TICKET, T0 + TTL)).toEqual([]);
      expect(await store.remove(TENANT, TICKET, "s1")).toBe(false);
      expect(await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "viewing", T0 + TTL), T0 + TTL)).toBe(true);
    });

    it("removes one socket and keeps the person while another tab is open", async () => {
      await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "replying", T0), T0);
      await store.upsert(TENANT, TICKET, "s2", live(ANA, "Ana Gómez", "viewing", T0), T0);
      expect(await store.remove(TENANT, TICKET, "s1")).toBe(true);
      expect(await store.remove(TENANT, TICKET, "s1")).toBe(false);
      expect((await store.viewers(TENANT, TICKET, T0)).map((v) => v.activity)).toEqual(["viewing"]);
    });

    it("keeps tickets and tenants apart", async () => {
      const otherTenant = "6741a00000000000000000a2";
      await store.upsert(TENANT, TICKET, "s1", live(ANA, "Ana Gómez", "viewing", T0), T0);
      expect(await store.viewers(otherTenant, TICKET, T0)).toEqual([]);
      expect(await store.viewers(TENANT, "6741a00000000000000000f2", T0)).toEqual([]);
    });
  });
}

storeContract("MemoryPresenceStore", async () => ({ store: new MemoryPresenceStore(), done: async () => undefined }));

// Needs a Redis server, e.g. HELPHARBOR_TEST_REDIS_URL=redis://localhost:6379/15 (the database is flushed).
const redisUrl = process.env.HELPHARBOR_TEST_REDIS_URL;
if (redisUrl) {
  storeContract("RedisPresenceStore", async () => {
    const redis = new Redis({ ...redisConnectionOptions(redisUrl), maxRetriesPerRequest: 2 });
    await redis.flushdb();
    return { store: new RedisPresenceStore(redis, TTL), done: () => redis.quit().then(() => undefined) };
  });

  describe("RedisPresenceStore keys", () => {
    it("expires a ticket's hash after two TTLs without heartbeats and skips unreadable fields", async () => {
      const redis = new Redis({ ...redisConnectionOptions(redisUrl), maxRetriesPerRequest: 2 });
      try {
        await redis.flushdb();
        const store = new RedisPresenceStore(redis, TTL);
        await store.upsert(TENANT, TICKET, "s1", { userId: ANA, displayName: "Ana Gómez", activity: "viewing", expiresAt: T0 + TTL }, T0);
        const ttl = await redis.pttl(presenceKey(TENANT, TICKET));
        expect(ttl).toBeGreaterThan(TTL);
        expect(ttl).toBeLessThanOrEqual(2 * TTL);
        await redis.hset(presenceKey(TENANT, TICKET), "junk", "not json");
        expect((await store.viewers(TENANT, TICKET, T0)).map((v) => v.userId)).toEqual([ANA]);
        expect(await redis.hexists(presenceKey(TENANT, TICKET), "junk")).toBe(0);
      } finally {
        await redis.quit();
      }
    });
  });
} else {
  it.skip("RedisPresenceStore (set HELPHARBOR_TEST_REDIS_URL)", () => undefined);
}
