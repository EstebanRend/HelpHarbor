import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { TicketListResponseSchema, type TicketSummary } from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections, type CounterDoc, type TicketDoc } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { DEMO_TENANTS, seedDemoIdentities } from "../src/seed/demo-identities";
import { SYNTHETIC_TICKET_COUNTS, buildSyntheticDataset, seedSyntheticTickets } from "../src/seed/synthetic-tickets";

const PASSWORD = "synthetic harbor fog";

describe("synthetic ticket seed (MongoDB with validators)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let uri: string;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    client = await new MongoClient(replSet.getUri()).connect();
  });

  afterAll(async () => {
    await client?.close();
    await replSet?.stop();
  });

  async function freshDb(name: string): Promise<Db> {
    uri = replSet.getUri(name);
    const db = client.db(name);
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());
    return db;
  }

  it("writes 400 tickets that pass the validators, and a reseed changes nothing", async () => {
    const db = await freshDb("synthetic_reseed");
    const first = await seedSyntheticTickets(db);
    expect(first.tickets).toBe(400);
    expect(first.inserted).toBe(first.customers + first.tickets + first.messages + first.events);
    expect(first.updated + first.unchanged).toBe(0);

    const second = await seedSyntheticTickets(db);
    expect(second.digest).toBe(first.digest);
    expect(second.inserted + second.updated).toBe(0);
    expect(second.unchanged).toBe(first.inserted);

    expect(await db.collection(Collections.tickets).countDocuments()).toBe(400);
    for (const tenant of DEMO_TENANTS) {
      const counter = await db
        .collection<CounterDoc>(Collections.counters)
        .findOne({ tenantId: new ObjectId(tenant._id), name: "ticket" });
      expect(counter?.seq).toBe(SYNTHETIC_TICKET_COUNTS[tenant.slug]);
    }
  });

  it("gives the same digest in two separate databases", async () => {
    const a = await seedSyntheticTickets(await freshDb("synthetic_a"));
    const b = await seedSyntheticTickets(await freshDb("synthetic_b"));
    expect(b.digest).toBe(a.digest);
  });

  it("repairs an edited synthetic ticket and keeps a higher counter", async () => {
    const db = await freshDb("synthetic_repair");
    await seedSyntheticTickets(db);
    const ticket = buildSyntheticDataset().tickets[0]!;
    await db.collection<TicketDoc>(Collections.tickets).updateOne({ _id: ticket._id }, { $set: { subject: "edited" } });
    await db
      .collection<CounterDoc>(Collections.counters)
      .updateOne({ tenantId: ticket.tenantId, name: "ticket" }, { $set: { seq: 900 } });

    const again = await seedSyntheticTickets(db);
    expect(again.updated).toBe(1);
    expect((await db.collection<TicketDoc>(Collections.tickets).findOne({ _id: ticket._id }))?.subject).toBe(ticket.subject);
    const counter = await db.collection<CounterDoc>(Collections.counters).findOne({ tenantId: ticket.tenantId, name: "ticket" });
    expect(counter?.seq).toBe(900);
  });

  it("refuses to overwrite ticket numbers it did not create", async () => {
    const db = await freshDb("synthetic_conflict");
    const real = { ...buildSyntheticDataset().tickets[4]!, _id: new ObjectId(), replyToken: "a".repeat(26) };
    await db.collection<TicketDoc>(Collections.tickets).insertOne(real);
    await expect(seedSyntheticTickets(db)).rejects.toThrow(/already has ticket #5/);
    expect(await db.collection(Collections.tickets).countDocuments()).toBe(1);
  });

  describe("served by the queue API", () => {
    let app: INestApplication;

    beforeAll(async () => {
      const db = await freshDb("synthetic_api");
      await seedSyntheticTickets(db);
      const config = loadConfig({ NODE_ENV: "test", MONGODB_URI: uri, REDIS_URL: "redis://localhost:6379" });
      const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
        .overrideProvider(APP_CONFIG)
        .useValue(config)
        .compile();
      app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
      await app.init();
    });

    afterAll(async () => {
      await app?.close();
    });

    it("pages through every ticket of the workspace exactly once", async () => {
      const agent = request.agent(app.getHttpServer());
      await agent
        .post("/api/v1/auth/login")
        .send({ email: "omar.lead@tidewater-telecom.example", password: PASSWORD })
        .expect(200);

      const seen: TicketSummary[] = [];
      let cursor: string | null = null;
      do {
        const res = await agent.get("/api/v1/tickets").query({ view: "all", limit: 30, ...(cursor ? { cursor } : {}) });
        expect(res.status).toBe(200);
        const page = TicketListResponseSchema.parse(res.body);
        seen.push(...page.tickets);
        cursor = page.nextCursor;
      } while (cursor);

      expect(seen).toHaveLength(SYNTHETIC_TICKET_COUNTS["tidewater-telecom"]!);
      expect(new Set(seen.map((t) => t.number)).size).toBe(seen.length);
      const activity = seen.map((t) => t.lastActivityAt);
      expect(activity).toEqual([...activity].sort().reverse());
    });
  });
});
