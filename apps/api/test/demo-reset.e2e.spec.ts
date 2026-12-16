import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections } from "../src/database/documents";
import { inspectIndexes } from "../src/database/index-check";
import { resetDemoDatabase, runDemoSeed } from "../src/seed/demo";
import { DEMO_USERS } from "../src/seed/demo-identities";
import { SYNTHETIC_TICKET_COUNTS } from "../src/seed/synthetic-tickets";

const PASSWORD = "reset harbor lantern";
const TOTAL_TICKETS = Object.values(SYNTHETIC_TICKET_COUNTS).reduce((sum, n) => sum + n, 0);

describe("demo seed and reset (MongoDB with validators)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    client = await new MongoClient(replSet.getUri()).connect();
  });

  afterAll(async () => {
    await client?.close();
    await replSet?.stop();
  });

  it("puts a used demo back to the freshly seeded state", async () => {
    const db = client.db("demo_reset");
    const fresh = await runDemoSeed(db, PASSWORD);
    expect(fresh.tickets).toBe(TOTAL_TICKETS);

    // What a visitor might leave behind: an extra ticket, a changed password, an extra collection.
    const sample = await db.collection(Collections.tickets).findOne({});
    await db.collection(Collections.tickets).insertOne({ ...sample, _id: new ObjectId(), number: 9_999, replyToken: "b".repeat(26) });
    await db.collection(Collections.users).updateMany({}, { $set: { passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$changed$changed" } });
    await db.collection("scratch_notes").insertOne({ note: "left over" });

    const reset = await resetDemoDatabase(db, PASSWORD);
    expect(reset.digest).toBe(fresh.digest);
    expect(await db.collection(Collections.tickets).countDocuments()).toBe(TOTAL_TICKETS);
    expect(await db.collection(Collections.tickets).countDocuments({ number: 9_999 })).toBe(0);
    expect((await db.listCollections({ name: "scratch_notes" }).toArray()).length).toBe(0);
    expect((await inspectIndexes(db)).problems).toEqual([]);

    // A seed right after the reset changes nothing.
    expect((await runDemoSeed(db, PASSWORD)).digest).toBe(fresh.digest);
  });

  it("checks the password before dropping anything", async () => {
    const db = client.db("demo_reset_refused");
    await runDemoSeed(db, PASSWORD);
    await expect(resetDemoDatabase(db, "short")).rejects.toThrow(/at least 12 characters/);
    expect(await db.collection(Collections.tickets).countDocuments()).toBe(TOTAL_TICKETS);
  });

  describe("after a reset", () => {
    let app: INestApplication;

    beforeAll(async () => {
      const db = client.db("demo_reset_login");
      await runDemoSeed(db, "an older demo password");
      await resetDemoDatabase(db, PASSWORD);
      const config = loadConfig({ NODE_ENV: "test", MONGODB_URI: replSet.getUri("demo_reset_login"), REDIS_URL: "redis://localhost:6379" });
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
      app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
    });

    it("signs in every demo account with the reset password, and only with it", async () => {
      for (const user of DEMO_USERS) {
        await request(app.getHttpServer()).post("/api/v1/auth/login").send({ email: user.email, password: PASSWORD }).expect(200);
      }
      await request(app.getHttpServer())
        .post("/api/v1/auth/login")
        .send({ email: DEMO_USERS[0]!.email, password: "an older demo password" })
        .expect(401);
    });
  });
});
