import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  KbGapReportResponseSchema,
  ReplyDraftSchema,
  SessionResponseSchema,
  SlaReconciliationResponseSchema,
  SlaReportResponseSchema,
} from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections, type ReportRollupDoc, type TicketEventDoc } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { ReportRollups } from "../src/reports/report-rollups";
import { localDay } from "../src/reports/sla-metrics";
import { DEMO_TENANTS, DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";

const PASSWORD = "lead reports";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const ACME = new ObjectId(DEMO_TENANTS.find((t) => t.slug === "acme-cloud")!._id);

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

/** Same story as `src/reports/sla-metrics.spec.ts`, stored as real ticket events of Acme (Europe/Madrid). */
const T = Object.fromEntries(["t1", "t2", "t3", "t4"].map((k) => [k, new ObjectId()]));
const FIXTURE: [ObjectId, TicketEventDoc["type"], string, string?][] = [
  [T.t1!, "ticket.created", "2026-10-24T08:00:00Z"],
  [T.t1!, "message.sent", "2026-10-24T08:30:00Z"],
  [T.t1!, "ticket.status_changed", "2026-10-25T22:30:00Z", "solved"],
  [T.t2!, "ticket.created", "2026-10-23T21:30:00Z"],
  [T.t2!, "sla.breached", "2026-10-24T05:00:00Z", "firstResponse"],
  [T.t2!, "message.sent", "2026-10-24T07:00:00Z"],
  [T.t3!, "ticket.created", "2026-10-25T22:59:00Z"],
  [T.t3!, "message.sent", "2026-10-25T23:00:00Z"],
  [T.t4!, "ticket.created", "2026-10-24T22:30:00Z"],
  [T.t4!, "sla.breached", "2026-10-25T00:30:00Z", "firstResponse"],
];

const eventDoc = (tenantId: ObjectId, [ticketId, type, iso, to]: (typeof FIXTURE)[number]): TicketEventDoc => ({
  _id: new ObjectId(),
  tenantId,
  ticketId,
  type,
  actor: { type: "system" },
  at: new Date(iso),
  payload: to ? { to } : {},
});

describe("lead reports (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;
  let rollups: ReportRollups;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_reports_test");
    client = await new MongoClient(uri).connect();
    db = client.db();
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());
    await db.collection<TicketEventDoc>(Collections.ticketEvents).insertMany(FIXTURE.map((row) => eventDoc(ACME, row)));
    const config = loadConfig({ NODE_ENV: "test", MONGODB_URI: uri, REDIS_URL: "redis://localhost:6379", WEB_ORIGIN, INBOUND_WEBHOOK_SECRET: SECRET });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).overrideProvider(APP_CONFIG).useValue(config).compile();
    app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
    await app.init();
    rollups = app.get(ReportRollups);
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;

  async function signIn(prefix: string, tenantSlug = "acme-cloud"): Promise<{ agent: TestAgent; csrf: string }> {
    const agent = request.agent(app.getHttpServer());
    const res = await agent.post("/api/v1/auth/login").set("Origin", WEB_ORIGIN).send({ email: demo(prefix).email, password: PASSWORD, tenantSlug }).expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  async function slaReport(agent: TestAgent, from: string, to: string) {
    const res = await agent.get(`/api/v1/reports/sla?from=${from}&to=${to}`).expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    return SlaReportResponseSchema.parse(res.body);
  }

  it("computes daily SLA metrics from the event log in the workspace's time zone", async () => {
    const { agent } = await signIn("luis");
    const report = await slaReport(agent, "2026-10-24", "2026-10-26");
    expect(report.timeZone).toBe("Europe/Madrid");
    expect(report.days).toEqual([
      {
        date: "2026-10-24",
        ticketsCreated: 1,
        firstResponse: { count: 2, medianMins: 30, p90Mins: 570 },
        resolution: { count: 0, medianMins: null, p90Mins: null },
        breaches: { firstResponse: 1, resolution: 0 },
        source: "live",
      },
      {
        date: "2026-10-25",
        ticketsCreated: 2,
        firstResponse: { count: 0, medianMins: null, p90Mins: null },
        resolution: { count: 1, medianMins: 2310, p90Mins: 2310 },
        breaches: { firstResponse: 1, resolution: 0 },
        source: "live",
      },
      {
        date: "2026-10-26",
        ticketsCreated: 0,
        firstResponse: { count: 1, medianMins: 1, p90Mins: 1 },
        resolution: { count: 0, medianMins: null, p90Mins: null },
        breaches: { firstResponse: 0, resolution: 0 },
        source: "live",
      },
    ]);
    expect(report.totals).toEqual({
      ticketsCreated: 3,
      firstResponse: { count: 3, medianMins: 30, p90Mins: 570 },
      resolution: { count: 1, medianMins: 2310, p90Mins: 2310 },
      breaches: { firstResponse: 2, resolution: 0 },
    });
  });

  it("stores rollups of complete days, serves them, and reconciles them with late events", async () => {
    const { agent } = await signIn("marta");
    const now = new Date("2026-10-27T12:00:00Z");
    // Two runs at once: both compute the same values, one row per day.
    const [a, b] = await Promise.all([rollups.runOnce(now, 7), rollups.runOnce(now, 7)]);
    expect(a.days).toBe(7 * a.tenants);
    expect(b.days).toBe(7 * b.tenants);
    const stored = await db.collection<ReportRollupDoc>(Collections.reportRollups).find({ tenantId: ACME }).sort({ date: 1 }).toArray();
    expect(stored.map((d) => d.date)).toEqual(["2026-10-20", "2026-10-21", "2026-10-22", "2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"]);
    expect(stored.find((d) => d.date === "2026-10-25")).toMatchObject({ timeZone: "Europe/Madrid", ticketsCreated: 2, resolutionSecs: [138_600] });

    const fromRollups = await slaReport(agent, "2026-10-24", "2026-10-27");
    expect(fromRollups.days.map((d) => [d.date, d.source])).toEqual([
      ["2026-10-24", "rollup"],
      ["2026-10-25", "rollup"],
      ["2026-10-26", "rollup"],
      ["2026-10-27", "live"],
    ]);
    expect(fromRollups.totals.breaches).toEqual({ firstResponse: 2, resolution: 0 });

    // A breach of the 25th noticed only now: the rollup is stale until the next run.
    await db.collection<TicketEventDoc>(Collections.ticketEvents).insertOne(eventDoc(ACME, [T.t1!, "sla.breached", "2026-10-25T21:00:00Z", "resolution"]));
    const recon = SlaReconciliationResponseSchema.parse((await agent.get("/api/v1/reports/sla/reconciliation?from=2026-10-19&to=2026-10-26").expect(200)).body);
    expect(recon.summary).toEqual({ match: 6, mismatch: 1, missing: 1 });
    expect(recon.days.find((d) => d.date === "2026-10-25")).toMatchObject({ status: "mismatch", differences: ["breaches.resolution"] });
    expect(recon.days.find((d) => d.date === "2026-10-19")).toMatchObject({ status: "missing", rollupComputedAt: null });

    const rerun = await rollups.runOnce(new Date("2026-10-27T13:00:00Z"), 7);
    expect(rerun.written).toBe(1);
    const after = SlaReconciliationResponseSchema.parse((await agent.get("/api/v1/reports/sla/reconciliation?from=2026-10-20&to=2026-10-26").expect(200)).body);
    expect(after.summary).toEqual({ match: 7, mismatch: 0, missing: 0 });
    expect((await slaReport(agent, "2026-10-25", "2026-10-25")).days[0]).toMatchObject({ source: "rollup", breaches: { firstResponse: 1, resolution: 1 } });
  });

  it("recomputes from the log when the workspace's time zone changed after a rollup", async () => {
    const { agent } = await signIn("luis");
    await db.collection(Collections.tenants).updateOne({ _id: ACME }, { $set: { timezone: "America/New_York" } });
    try {
      const report = await slaReport(agent, "2026-10-24", "2026-10-24");
      expect(report.timeZone).toBe("America/New_York");
      expect(report.days[0]!.source).toBe("live");
    } finally {
      await db.collection(Collections.tenants).updateOne({ _id: ACME }, { $set: { timezone: "Europe/Madrid" } });
    }
  });

  it("is for leads and admins only, and only sees the caller's workspace", async () => {
    const { agent: ana } = await signIn("ana");
    for (const path of ["sla", "sla/reconciliation", "kb-gaps"]) {
      const res = await ana.get(`/api/v1/reports/${path}?from=2026-10-24&to=2026-10-26`).expect(403);
      expect(errorCode(res.body)).toBe("forbidden");
    }
    await request(app.getHttpServer()).get("/api/v1/reports/sla?from=2026-10-24&to=2026-10-26").expect(401);

    const { agent: hugo } = await signIn("hugo", "globex-hosting");
    const globex = await slaReport(hugo, "2026-10-24", "2026-10-26");
    expect(globex.timeZone).toBe("America/Bogota");
    expect(globex.totals).toMatchObject({ ticketsCreated: 0, breaches: { firstResponse: 0, resolution: 0 } });
    expect(globex.totals.firstResponse.count).toBe(0);
  });

  it("refuses malformed, reversed, too long and extra query parameters", async () => {
    const { agent } = await signIn("luis");
    for (const query of ["from=2026-10-24", "from=2026-10-26&to=2026-10-24", "from=2026-02-30&to=2026-03-01", "from=2026-01-01&to=2026-04-30", "from=2026-10-24&to=2026-10-26&tenantId=x", "from=2026-10-24&to=2026-10-26&to=2026-10-27"]) {
      const res = await agent.get(`/api/v1/reports/sla?${query}`).expect(400);
      expect(errorCode(res.body)).toBe("validation_failed");
    }
  });

  it("groups no-coverage drafts into KB gaps without exposing ticket text", async () => {
    const ana = await signIn("ana");
    let seq = 0;
    const ticket = async (subject: string, text: string) => {
      seq += 1;
      const raw = JSON.stringify({
        messageId: `<r${seq}.${Date.now()}@mail.northwind.example>`,
        from: { email: `dana.pike${seq}@northwind.example`, name: "Dana Pike" },
        to: "acme-cloud@inbound.helpharbor.example",
        subject,
        text,
        sentAt: new Date(Date.now() - 60_000).toISOString(),
      });
      const res = await request(app.getHttpServer())
        .post("/api/v1/inbound/email")
        .set("Content-Type", "application/json")
        .set(INBOUND_SIGNATURE_HEADER, signInboundRequest(SECRET, raw))
        .send(raw)
        .expect(201);
      const ticketId = InboundEmailResultSchema.parse(res.body).ticketId;
      const draft = await ana.agent.post(`/api/v1/tickets/${ticketId}/ai/drafts`).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, ana.csrf).send().expect(201);
      expect(ReplyDraftSchema.parse(draft.body).status).toBe("no_coverage");
    };
    await ticket("Okta SAML single sign-on setup", "How do we connect Okta over SAML? Reach me at dana@northwind.example");
    await ticket("SAML with Okta keeps failing", "Our Okta SAML sign-on fails after login. Card 4111 1111 1111 1111 on file.");
    await ticket("Change invoice currency", "Can invoices be issued in euros instead of dollars?");

    const today = localDay("Europe/Madrid", new Date());
    const { agent } = await signIn("luis");
    const res = await agent.get(`/api/v1/reports/kb-gaps?from=${today}&to=${today}`).expect(200);
    const report = KbGapReportResponseSchema.parse(res.body);
    expect(report.totals).toMatchObject({ drafts: 3, noCoverage: 3, unanswered: 0 });
    expect(report.truncated).toBe(false);
    expect(report.groups[0]).toMatchObject({ tickets: 2, noCoverage: 2, unanswered: 0 });
    expect(report.groups[0]!.terms.slice(0, 2)).toEqual(["okta", "saml"]);
    expect(report.groups[0]!.ticketNumbers).toHaveLength(2);
    expect(report.groups[1]!.terms).toEqual(expect.arrayContaining(["invoice", "currency"]));
    const text = JSON.stringify(res.body);
    for (const leaked of ["northwind", "dana", "4111", "Dana Pike"]) expect(text).not.toContain(leaked);

    const { agent: hugo } = await signIn("hugo", "globex-hosting");
    const globex = KbGapReportResponseSchema.parse((await hugo.get(`/api/v1/reports/kb-gaps?from=${today}&to=${today}`).expect(200)).body);
    expect(globex.groups).toEqual([]);
    expect(globex.totals.drafts).toBe(0);
  });
});
