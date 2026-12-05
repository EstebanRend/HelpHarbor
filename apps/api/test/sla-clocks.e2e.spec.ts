import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  IDEMPOTENCY_KEY_HEADER,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  SessionResponseSchema,
  SlaCalendarResponseSchema,
  TicketDetailSchema,
  TicketListResponseSchema,
  TicketTimelineResponseSchema,
  type TicketDetail,
} from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections, type TicketDoc } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { SlaBreachChecker } from "../src/sla/sla-breach-checker";
import { DEMO_TENANTS, DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { seedDemoSla } from "../src/seed/demo-sla";

const PASSWORD = "clocks pause and resume";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const ACME = "acme-cloud@inbound.helpharbor.example";
const ACME_ID = new ObjectId(DEMO_TENANTS[0]._id);
const HOUR = 3_600_000;

/** Every minute counts, so the tests do not depend on the weekday or hour they run at. */
const ALWAYS_OPEN = {
  timeZone: "Europe/Madrid",
  weekly: Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [{ start: "00:00", end: "24:00" }]])),
  holidays: [],
};

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

interface Staff {
  agent: TestAgent;
  csrf: string;
}

let seq = 0;

describe("SLA clocks, re-targeting and the breach check (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;
  let checker: SlaBreachChecker;
  let marta: Staff;
  let ana: Staff;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_sla_clocks_test");
    client = await new MongoClient(uri).connect();
    db = client.db();
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());
    await seedDemoSla(db);

    const config = loadConfig({
      NODE_ENV: "test",
      MONGODB_URI: uri,
      REDIS_URL: "redis://localhost:6379",
      WEB_ORIGIN,
      INBOUND_WEBHOOK_SECRET: SECRET,
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .compile();
    app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
    await app.init();
    checker = app.get(SlaBreachChecker);

    marta = await signIn("marta");
    ana = await signIn("ana");
    const calendar = await marta.agent.get("/api/v1/sla/calendar").expect(200);
    await send(marta, "put", "/api/v1/sla/calendar", ALWAYS_OPEN, String(calendar.headers.etag)).expect(201);
    await send(marta, "put", "/api/v1/sla/policies/normal", { firstResponseMins: 60, resolutionMins: 240 }, '"sla-policy.normal.1"').expect(201);
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  async function signIn(prefix: string): Promise<Staff> {
    const agent = request.agent(app.getHttpServer());
    const res = await agent
      .post("/api/v1/auth/login")
      .set("Origin", WEB_ORIGIN)
      .send({ email: demo(prefix).email, password: PASSWORD, tenantSlug: "acme-cloud" })
      .expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  function send(staff: Staff, method: "put" | "patch" | "post", path: string, body: object, ifMatch?: string) {
    let req = staff.agent[method](path).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (ifMatch !== undefined) req = req.set("If-Match", ifMatch);
    return req.send(body);
  }

  async function mail(extra: object = {}): Promise<{ ticketId: string; messageId: string }> {
    seq += 1;
    const messageId = `<clk${seq}.${Date.now()}@mail.northwind.example>`;
    const raw = JSON.stringify({
      messageId,
      from: { email: "noor.haddad@northwind.example", name: "Noor Haddad" },
      to: ACME,
      subject: "Backups are failing",
      text: "Nightly backups failed twice.",
      sentAt: new Date(Date.now() - 1000).toISOString(),
      ...extra,
    });
    const res = await request(app.getHttpServer())
      .post("/api/v1/inbound/email")
      .set("Content-Type", "application/json")
      .set(INBOUND_SIGNATURE_HEADER, signInboundRequest(SECRET, raw))
      .send(raw);
    expect([200, 201]).toContain(res.status);
    return { ticketId: InboundEmailResultSchema.parse(res.body).ticketId, messageId };
  }

  async function load(id: string): Promise<{ detail: TicketDetail; etag: string }> {
    const res = await ana.agent.get(`/api/v1/tickets/${id}`).expect(200);
    return { detail: TicketDetailSchema.parse(res.body), etag: String(res.headers.etag) };
  }

  async function patch(id: string, body: object): Promise<TicketDetail> {
    const { etag } = await load(id);
    const res = await send(ana, "patch", `/api/v1/tickets/${id}`, body, etag).expect(200);
    return TicketDetailSchema.parse(res.body);
  }

  async function reply(id: string, kind: "public" | "internal"): Promise<TicketDetail> {
    const { etag } = await load(id);
    const res = await send(ana, "post", `/api/v1/tickets/${id}/messages`, { kind, bodyText: "Looking into it." }, etag)
      .set(IDEMPOTENCY_KEY_HEADER, `clk-${Date.now()}-${++seq}`)
      .expect(201);
    return TicketDetailSchema.parse(res.body.ticket);
  }

  const ticketDoc = (id: string) => db.collection<TicketDoc>(Collections.tickets).findOne({ _id: new ObjectId(id) });
  const breaches = (id: string) =>
    db.collection(Collections.slaBreaches).find({ ticketId: new ObjectId(id) }).sort({ target: 1 }).toArray();
  const timelineTypes = async (id: string) =>
    TicketTimelineResponseSchema.parse((await ana.agent.get(`/api/v1/tickets/${id}/events`).expect(200)).body).events.map(
      (e) => e.type,
    );

  it("starts both clocks on the new ticket and shows them in the queue and the detail", async () => {
    const { ticketId } = await mail();
    const { detail } = await load(ticketId);
    const sla = detail.sla!;
    expect(sla).toMatchObject({ calendarVersion: 2, policyVersion: 2, firstResponseMins: 60, resolutionMins: 240 });
    expect(sla.firstResponse).toMatchObject({ targetMins: 60, state: "running", consumedMs: 0, since: sla.startedAt });
    expect(Date.parse(sla.firstResponse.dueAt!) - Date.parse(sla.startedAt)).toBe(HOUR);
    expect(sla.resolution.dueAt).toBe(sla.resolutionDueAt);

    const queue = TicketListResponseSchema.parse((await ana.agent.get("/api/v1/tickets?view=all").expect(200)).body);
    expect(queue.tickets.find((t) => t.id === ticketId)!.sla).toEqual(sla);
    expect((await ticketDoc(ticketId))!.slaNextCheckAt).toEqual(new Date(sla.firstResponse.dueAt!));
  });

  it("pauses while waiting on the customer, resumes on their reply, and stops first response at the first public reply", async () => {
    const { ticketId, messageId } = await mail();
    const pending = await patch(ticketId, { status: "pending_customer" });
    expect([pending.sla!.firstResponse.state, pending.sla!.resolution.state]).toEqual(["paused", "paused"]);
    expect([pending.sla!.firstResponse.dueAt, pending.sla!.resolution.dueAt]).toEqual([null, null]);
    expect((await ticketDoc(ticketId))!.slaNextCheckAt).toBeNull();

    await mail({ subject: "Re: Backups are failing", inReplyTo: messageId, text: "Here are the logs." });
    const resumed = (await load(ticketId)).detail;
    expect(resumed.status).toBe("open");
    expect(resumed.sla!.firstResponse).toMatchObject({ state: "running" });
    expect(Date.parse(resumed.sla!.firstResponse.dueAt!)).toBeGreaterThan(Date.parse(pending.sla!.firstResponse.since));

    // An internal note is not a response.
    expect((await reply(ticketId, "internal")).sla!.firstResponse.state).toBe("running");
    const replied = await reply(ticketId, "public");
    expect(replied.sla!.firstResponse).toMatchObject({ state: "stopped", dueAt: null });
    expect(replied.sla!.resolution.state).toBe("running");

    const solved = await patch(ticketId, { status: "solved" });
    expect(solved.sla!.resolution).toMatchObject({ state: "stopped", dueAt: null });
    const reopened = await patch(ticketId, { status: "open" });
    expect(reopened.sla!.resolution.state).toBe("running");
    expect(reopened.sla!.resolution.consumedMs).toBe(solved.sla!.resolution.consumedMs);
    expect(reopened.sla!.firstResponse.state).toBe("stopped");
  });

  it("re-targets on a priority change and records it in the history; policy edits never rewrite existing tickets", async () => {
    const { ticketId } = await mail();
    const before = (await load(ticketId)).detail.sla!;

    // A new normal policy version applies to new tickets only.
    await send(marta, "put", "/api/v1/sla/policies/normal", { firstResponseMins: 90, resolutionMins: 300 }, '"sla-policy.normal.2"').expect(201);
    expect((await load(ticketId)).detail.sla).toEqual(before);
    const { ticketId: later } = await mail();
    expect((await load(later)).detail.sla).toMatchObject({ policyVersion: 3, firstResponseMins: 90 });

    // So does a calendar edit.
    const calendar = SlaCalendarResponseSchema.parse((await marta.agent.get("/api/v1/sla/calendar").expect(200)).body).calendar!;
    await send(marta, "put", "/api/v1/sla/calendar", { ...ALWAYS_OPEN, holidays: ["2031-01-01"] }, `"sla-calendar.${calendar.version}"`).expect(201);
    expect((await load(ticketId)).detail.sla).toEqual(before);

    const urgent = await patch(ticketId, { priority: "urgent" });
    expect(urgent.sla).toMatchObject({
      priority: "urgent",
      policyVersion: 1,
      firstResponseMins: 60,
      resolutionMins: 480,
      calendarVersion: before.calendarVersion,
      startedAt: before.startedAt,
      firstResponseDueAt: before.firstResponseDueAt,
    });
    expect(Date.parse(urgent.sla!.resolution.dueAt!) - Date.parse(before.startedAt)).toBe(8 * HOUR);
    expect(await timelineTypes(ticketId)).toContain("sla.retargeted");

    await send(marta, "put", "/api/v1/sla/policies/normal", { firstResponseMins: 60, resolutionMins: 240 }, '"sla-policy.normal.3"').expect(201);
  });

  it("the breach check records each missed target exactly once, even when runs overlap", async () => {
    const { ticketId } = await mail();
    const { detail, etag } = await load(ticketId);
    const startedAt = Date.parse(detail.sla!.startedAt);

    // Nothing is due yet.
    expect((await checker.runOnce(new Date(startedAt + 30 * 60_000))).breaches).toBe(0);

    const firstRun = await checker.runOnce(new Date(startedAt + 2 * HOUR));
    expect(firstRun.breaches).toBeGreaterThanOrEqual(1);
    expect((await breaches(ticketId)).map((b) => [b.target, b.breachedAt.toISOString(), b.detectedBy])).toEqual([
      ["firstResponse", detail.sla!.firstResponse.dueAt, "job"],
    ]);

    // Six overlapping runs after the resolution due time: one more row, not six.
    await Promise.all(Array.from({ length: 6 }, () => checker.runOnce(new Date(startedAt + 5 * HOUR))));
    const rows = await breaches(ticketId);
    expect(rows.map((b) => b.target)).toEqual(["firstResponse", "resolution"]);
    expect(rows[1]!.breachedAt.toISOString()).toBe(detail.sla!.resolution.dueAt);
    expect((await timelineTypes(ticketId)).filter((t) => t === "sla.breached")).toHaveLength(2);
    expect(await db.collection(Collections.outboxEvents).countDocuments({ type: "sla.breached", aggregateId: new ObjectId(ticketId) })).toBe(2);

    // The representation did not change: same version, same ETag, nothing left to check.
    const after = await load(ticketId);
    expect([after.etag, after.detail.sla]).toEqual([etag, detail.sla]);
    expect((await ticketDoc(ticketId))!.slaNextCheckAt).toBeNull();
    await checker.runOnce(new Date(startedAt + 9 * HOUR));
    expect(await breaches(ticketId)).toHaveLength(2);
  });

  it("a ticket that changes after the check read it is left to the command", async () => {
    const { ticketId } = await mail();
    const doc = (await ticketDoc(ticketId))!;
    await patch(ticketId, { status: "on_hold" });
    // The checker's re-read sees the paused ticket: nothing to check any more.
    expect(await checker.checkTicket(ACME_ID, doc._id, new Date(doc.createdAt.getTime() + 2 * HOUR))).toBe(0);
    expect(await breaches(ticketId)).toEqual([]);
  });

  it("a command that hides an overdue target records the breach itself", async () => {
    const { ticketId } = await mail();
    // Move the clocks two hours back, as if the ticket had waited that long.
    const doc = (await ticketDoc(ticketId))!;
    const shift = (d: Date | null | undefined) => (d ? new Date(d.getTime() - 2 * HOUR) : d);
    const sla = doc.sla!;
    await db.collection<TicketDoc>(Collections.tickets).updateOne(
      { _id: doc._id },
      {
        $set: {
          "sla.startedAt": shift(sla.startedAt)!,
          "sla.firstResponse.clock.since": shift(sla.firstResponse!.clock.since)!,
          "sla.firstResponse.dueAt": shift(sla.firstResponse!.dueAt),
          "sla.resolution.clock.since": shift(sla.resolution!.clock.since)!,
          "sla.resolution.dueAt": shift(sla.resolution!.dueAt),
        },
      },
    );
    const pending = await patch(ticketId, { status: "pending_customer" });
    expect(pending.sla!.firstResponse.state).toBe("paused");
    expect((await breaches(ticketId)).map((b) => [b.target, b.detectedBy])).toEqual([["firstResponse", "command"]]);
    await checker.runOnce(new Date(Date.now() + 10 * HOUR));
    expect(await breaches(ticketId)).toHaveLength(1);
  });
});
