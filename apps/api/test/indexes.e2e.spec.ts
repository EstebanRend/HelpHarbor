import { MongoClient, type Db, type Document, type IndexDescription } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import { compareCollectionIndexes, describeProblem, inspectIndexes } from "../src/database/index-check";
import { COLLECTION_SPECS, ensureCollections } from "../src/database/schema";

describe("index check", () => {
  describe("compareCollectionIndexes", () => {
    const declared: IndexDescription[] = [
      { key: { tenantId: 1, number: 1 }, name: "tenant_number_unique", unique: true },
      { key: { expiresAt: 1 }, name: "expires_ttl", expireAfterSeconds: 0 },
      { key: { tenantId: 1, slaNextCheckAt: 1 }, name: "partial", partialFilterExpression: { slaNextCheckAt: { $type: "date" } } },
    ];
    const asServer: Document[] = [
      { v: 2, key: { _id: 1 }, name: "_id_" },
      { v: 2, key: { tenantId: 1, number: 1 }, name: "tenant_number_unique", unique: true },
      { v: 2, key: { expiresAt: 1 }, name: "expires_ttl", expireAfterSeconds: 0 },
      { v: 2, key: { tenantId: 1, slaNextCheckAt: 1 }, name: "partial", partialFilterExpression: { slaNextCheckAt: { $type: "date" } } },
    ];

    it("accepts indexes that match key and options", () => {
      expect(compareCollectionIndexes("tickets", declared, asServer)).toEqual({ matching: 3, problems: [], extra: [] });
    });

    it("reports missing indexes and indexes the code does not declare", () => {
      const actual: Document[] = [asServer[0]!, asServer[1]!, { v: 2, key: { subject: 1 }, name: "by_hand" }];
      const result = compareCollectionIndexes("tickets", declared, actual);
      expect(result.problems.map(describeProblem)).toEqual([
        "tickets.expires_ttl: index missing",
        "tickets.partial: index missing",
      ]);
      expect(result.extra).toEqual([{ collection: "tickets", index: "by_hand" }]);
    });

    it("notices a changed key order, a lost unique flag, a different TTL and a different partial filter", () => {
      const actual = [
        { key: { number: 1, tenantId: 1 }, name: "tenant_number_unique" },
        { key: { expiresAt: 1 }, name: "expires_ttl", expireAfterSeconds: 3600 },
        { key: { tenantId: 1, slaNextCheckAt: 1 }, name: "partial", partialFilterExpression: { slaNextCheckAt: { $exists: true } } },
      ];
      const result = compareCollectionIndexes("tickets", declared, actual);
      expect(result.matching).toBe(0);
      expect(result.problems.map(describeProblem)).toEqual([
        "tickets.tenant_number_unique: differs in key, unique",
        "tickets.expires_ttl: differs in expireAfterSeconds",
        "tickets.partial: differs in partialFilterExpression",
      ]);
    });

    it("treats an explicit unique: false like an absent option", () => {
      const result = compareCollectionIndexes(
        "users",
        [{ key: { userId: 1 }, name: "user" }],
        [{ key: { userId: 1 }, name: "user", unique: false }],
      );
      expect(result).toEqual({ matching: 1, problems: [], extra: [] });
    });
  });

  describe("against MongoDB", () => {
    let replSet: MongoMemoryReplSet;
    let client: MongoClient;
    let db: Db;
    const declaredCount = Object.values(COLLECTION_SPECS).reduce((sum, spec) => sum + spec.indexes.length, 0);

    beforeAll(async () => {
      replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
      client = await MongoClient.connect(replSet.getUri());
      db = client.db("helpharbor_indexes");
    });

    afterAll(async () => {
      await client?.close();
      await replSet?.stop();
    });

    it("reports every collection missing on an empty database and creates nothing", async () => {
      const report = await inspectIndexes(db);
      expect(report.matching).toBe(0);
      expect(report.problems).toHaveLength(Object.keys(COLLECTION_SPECS).length);
      expect(report.problems.every((p) => p.kind === "missing_collection")).toBe(true);
      expect(await db.listCollections().toArray()).toEqual([]);
    });

    it("finds every declared index after ensureCollections, also when it runs twice", async () => {
      await ensureCollections(db);
      await ensureCollections(db);
      const report = await inspectIndexes(db);
      expect(report).toEqual({
        collections: Object.keys(COLLECTION_SPECS).length,
        matching: declaredCount,
        problems: [],
        extra: [],
      });
    });

    it("flags a dropped index and a hand-made one, and ensureCollections repairs the drop", async () => {
      await db.collection("sessions").dropIndex("expires_ttl");
      await db.collection("tickets").createIndex({ subject: 1 }, { name: "by_hand" });

      const broken = await inspectIndexes(db);
      expect(broken.problems.map(describeProblem)).toEqual(["sessions.expires_ttl: index missing"]);
      expect(broken.extra).toEqual([{ collection: "tickets", index: "by_hand" }]);

      await ensureCollections(db);
      const repaired = await inspectIndexes(db);
      expect(repaired.problems).toEqual([]);
      expect(repaired.matching).toBe(declaredCount);
    });
  });
});
