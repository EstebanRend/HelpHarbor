import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  SLA_TARGET_MAX_MINUTES,
  SessionResponseSchema,
  SlaCalendarInputSchema,
  SlaCalendarResponseSchema,
  SlaPolicyListResponseSchema,
  SlaPolicySchema,
  TicketDetailSchema,
} from "@helpharbor/contracts";
import { addBusinessMinutes, MAX_TARGET_MINUTES } from "@helpharbor/sla-engine";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { DEMO_TENANTS, DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { DEMO_CALENDARS, seedDemoSla } from "../src/seed/demo-sla";

const PASSWORD = "business hours only";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const INBOX = { acme: "acme-cloud@inbound.helpharbor.example", globex: "globex-hosting@inbound.helpharbor.example" };
const ACME_ID = new ObjectId(DEMO_TENANTS[0]._id);
const GLOBEX_ID = new ObjectId(DEMO_TENANTS[1]._id);

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

interface Staff {
  agent: TestAgent;
  csrf: string;
}

const NEW_HOURS = {
  timeZone: "Europe/Madrid",
  weekly: {
    mon: [{ start: "13:00", end: "19:00" }, { start: "08:00", end: "12:00" }],
    tue: [{ start: "08:00", end: "19:00" }],
    wed: [{ start: "08:00", end: "19:00" }],
    thu: [{ start: "08:00", end: "19:00" }],
    fri: [{ start: "08:00", end: "15:00" }],
  },
  holidays: ["2027-01-06", "2026-12-25"],
};

let seq = 0;

describe("SLA calendars, policies and ticket snapshots (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_sla_test");
    client = await new MongoClient(uri).connect();
    db = client.db();
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());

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
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  beforeEach(async () => {
    await db.collection(Collections.slaCalendars).deleteMany({});
    await db.collection(Collections.slaPolicies).deleteMany({});
    await seedDemoSla(db);
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;
  const count = (name: string, filter: object = {}) => db.collection(name).countDocuments(filter);

  async function signIn(prefix: string, tenantSlug = "acme-cloud"): Promise<Staff> {
    const agent = request.agent(app.getHttpServer());
    const res = await agent
      .post("/api/v1/auth/login")
      .set("Origin", WEB_ORIGIN)
      .send({ email: demo(prefix).email, password: PASSWORD, tenantSlug })
      .expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  function put(staff: Staff, path: string, body: object, ifMatch?: string) {
    let req = staff.agent.put(path).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (ifMatch !== undefined) req = req.set("If-Match", ifMatch);
    return req.send(body);
  }

  async function newTicket(inbox = INBOX.acme): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<sla${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: `kim.sato${seq}@northwind.example`, name: "Kim Sato" },
      to: inbox,
      subject: "Cannot reach the dashboard",
      text: "The dashboard times out since this morning.",
      sentAt: new Date(Date.now() - 60_000).toISOString(),
    });
    const res = await request(app.getHttpServer())
      .post("/api/v1/inbound/email")
      .set("Content-Type", "application/json")
      .set(INBOUND_SIGNATURE_HEADER, signInboundRequest(SECRET, raw))
      .send(raw)
      .expect(201);
    return InboundEmailResultSchema.parse(res.body).ticketId;
  }

  async function ticketSla(staff: Staff, id: string) {
    const res = await staff.agent.get(`/api/v1/tickets/${id}`).expect(200);
    return TicketDetailSchema.parse(res.body).sla;
  }

  it("keeps the contract and engine target limits equal", () => {
    expect(SLA_TARGET_MAX_MINUTES).toBe(MAX_TARGET_MINUTES);
  });

  describe("business calendar", () => {
    it("every role reads its own workspace's calendar with a version ETag", async () => {
      const ana = await signIn("ana");
      const res = await ana.agent.get("/api/v1/sla/calendar").expect(200);
      expect(res.headers.etag).toBe('"sla-calendar.1"');
      const { calendar } = SlaCalendarResponseSchema.parse(res.body);
      expect(calendar).toMatchObject({ version: 1, timeZone: "Europe/Madrid", holidays: DEMO_CALENDARS["acme-cloud"]!.holidays });
      expect(calendar!.weekly.mon).toEqual([{ start: "09:00", end: "18:00" }]);
      expect(calendar!.weekly.sat).toEqual([]);

      const tomas = await signIn("tomas", "globex-hosting");
      const globex = SlaCalendarResponseSchema.parse((await tomas.agent.get("/api/v1/sla/calendar").expect(200)).body);
      expect(globex.calendar!.timeZone).toBe("America/Bogota");
    });

    it("answers null and ETag version 0 before the first save; the first save needs that tag", async () => {
      await db.collection(Collections.slaCalendars).deleteMany({ tenantId: ACME_ID });
      const marta = await signIn("marta");
      const res = await marta.agent.get("/api/v1/sla/calendar").expect(200);
      expect([res.headers.etag, res.body]).toEqual(['"sla-calendar.0"', { calendar: null }]);
      const saved = await put(marta, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.0"');
      expect(saved.status).toBe(201);
      expect(SlaCalendarResponseSchema.parse(saved.body).calendar!.version).toBe(1);
    });

    it("only admins save; agents and leads get 403 and nothing is written", async () => {
      for (const prefix of ["ana", "luis"]) {
        const staff = await signIn(prefix);
        const res = await put(staff, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.1"');
        expect([res.status, errorCode(res.body)]).toEqual([403, "forbidden"]);
      }
      expect(await count(Collections.slaCalendars, { tenantId: ACME_ID })).toBe(1);
    });

    it("appends version 2 in canonical order and keeps version 1; an identical save writes nothing", async () => {
      const marta = await signIn("marta");
      const saved = await put(marta, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.1"');
      expect(saved.status).toBe(201);
      expect(saved.headers.etag).toBe('"sla-calendar.2"');
      const calendar = SlaCalendarResponseSchema.parse(saved.body).calendar!;
      expect(calendar.version).toBe(2);
      expect(calendar.weekly.mon).toEqual([{ start: "08:00", end: "12:00" }, { start: "13:00", end: "19:00" }]);
      expect(calendar.holidays).toEqual(["2026-12-25", "2027-01-06"]);

      const again = await put(marta, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.2"');
      expect([again.status, again.headers.etag]).toEqual([200, '"sla-calendar.2"']);
      const versions = await db.collection(Collections.slaCalendars).find({ tenantId: ACME_ID }).sort({ version: 1 }).toArray();
      expect(versions.map((v) => [v.version, v.timeZone, v.weekly.mon.length])).toEqual([
        [1, "Europe/Madrid", 1],
        [2, "Europe/Madrid", 2],
      ]);
    });

    it("needs a usable If-Match; a stale version gets 409 with the latest calendar", async () => {
      const marta = await signIn("marta");
      const missing = await put(marta, "/api/v1/sla/calendar", NEW_HOURS);
      expect([missing.status, errorCode(missing.body)]).toEqual([428, "precondition_required"]);
      for (const tag of ["*", 'W/"sla-calendar.1"', '"sla-calendar.01"', '"sla-policy.high.1"', '"sla-calendar.1", "sla-calendar.2"']) {
        const res = await put(marta, "/api/v1/sla/calendar", NEW_HOURS, tag);
        expect([tag, res.status, errorCode(res.body)]).toEqual([tag, 412, "precondition_failed"]);
      }
      const stale = await put(marta, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.0"');
      expect([stale.status, errorCode(stale.body)]).toEqual([409, "version_conflict"]);
      expect(SlaCalendarResponseSchema.parse(stale.body.latest).calendar!.version).toBe(1);
      expect(await count(Collections.slaCalendars, { tenantId: ACME_ID })).toBe(1);
    });

    it("refuses invalid calendars with every problem and its path", async () => {
      const marta = await signIn("marta");
      const res = await put(
        marta,
        "/api/v1/sla/calendar",
        {
          timeZone: "Europe/Atlantis",
          weekly: { mon: [{ start: "09:00", end: "13:00" }, { start: "12:00", end: "18:00" }], tue: [{ start: "18:00", end: "09:00" }] },
          holidays: ["2026-02-30"],
        },
        '"sla-calendar.1"',
      );
      expect([res.status, errorCode(res.body)]).toEqual([422, "invalid_calendar"]);
      expect(res.body.issues.map((i: { path: string; code: string }) => `${i.path} ${i.code}`)).toEqual([
        "timeZone invalid_time_zone",
        "weekly.mon.1 overlapping_windows",
        "weekly.tue.0 empty_window",
        "holidays.0 invalid_date",
      ]);
      const shape = await put(marta, "/api/v1/sla/calendar", { ...NEW_HOURS, tenantId: GLOBEX_ID.toHexString() }, '"sla-calendar.1"');
      expect([shape.status, errorCode(shape.body)]).toEqual([400, "validation_failed"]);
      expect(await count(Collections.slaCalendars, { tenantId: ACME_ID })).toBe(1);
    });

    it("lets exactly one of several concurrent saves of the same version win", async () => {
      const marta = await signIn("marta");
      const variants = [1, 2, 3, 4, 5].map((i) => ({ ...NEW_HOURS, holidays: [`2027-02-0${i}`] }));
      const results = await Promise.all(variants.map((body) => put(marta, "/api/v1/sla/calendar", body, '"sla-calendar.1"')));
      expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409]);
      expect(await count(Collections.slaCalendars, { tenantId: ACME_ID })).toBe(2);
    });

    it("a save in one workspace never touches another", async () => {
      const grace = await signIn("grace", "globex-hosting");
      expect((await put(grace, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.1"')).status).toBe(201);
      expect(await count(Collections.slaCalendars, { tenantId: GLOBEX_ID })).toBe(2);
      expect(await count(Collections.slaCalendars, { tenantId: ACME_ID })).toBe(1);
    });
  });

  describe("policies", () => {
    it("lists the current version per priority", async () => {
      const ana = await signIn("ana");
      const { policies } = SlaPolicyListResponseSchema.parse((await ana.agent.get("/api/v1/sla/policies").expect(200)).body);
      expect(policies.map((p) => [p.priority, p.current?.version, p.current?.firstResponseMins])).toEqual([
        ["low", 1, 1440],
        ["normal", 1, 480],
        ["high", 1, 240],
        ["urgent", 1, 60],
      ]);
    });

    it("an admin saves a new version for one priority; the others stay", async () => {
      const marta = await signIn("marta");
      const res = await put(marta, "/api/v1/sla/policies/high", { firstResponseMins: 120, resolutionMins: 960 }, '"sla-policy.high.1"');
      expect(res.status).toBe(201);
      expect(res.headers.etag).toBe('"sla-policy.high.2"');
      expect(SlaPolicySchema.parse(res.body)).toMatchObject({ priority: "high", version: 2, firstResponseMins: 120 });
      const same = await put(marta, "/api/v1/sla/policies/high", { firstResponseMins: 120, resolutionMins: 960 }, '"sla-policy.high.2"');
      expect(same.status).toBe(200);

      const { policies } = SlaPolicyListResponseSchema.parse((await marta.agent.get("/api/v1/sla/policies").expect(200)).body);
      expect(policies.map((p) => p.current?.version)).toEqual([1, 1, 2, 1]);
      expect(await count(Collections.slaPolicies, { tenantId: ACME_ID, priority: "high" })).toBe(2);
    });

    it("refuses bad targets, unknown priorities, other roles and stale or foreign tags", async () => {
      const marta = await signIn("marta");
      for (const body of [
        { firstResponseMins: 240, resolutionMins: 60 },
        { firstResponseMins: 0, resolutionMins: 60 },
        { firstResponseMins: 1.5, resolutionMins: 60 },
        { firstResponseMins: 60, resolutionMins: SLA_TARGET_MAX_MINUTES + 1 },
        { firstResponseMins: 60, resolutionMins: 120, priority: "urgent" },
      ]) {
        const res = await put(marta, "/api/v1/sla/policies/high", body, '"sla-policy.high.1"');
        expect([res.status, errorCode(res.body)]).toEqual([400, "validation_failed"]);
      }
      const ok = { firstResponseMins: 30, resolutionMins: 240 };
      const unknown = await put(marta, "/api/v1/sla/policies/critical", ok, '"sla-policy.critical.1"');
      expect([unknown.status, errorCode(unknown.body)]).toEqual([404, "not_found"]);
      const foreign = await put(marta, "/api/v1/sla/policies/urgent", ok, '"sla-policy.high.1"');
      expect([foreign.status, errorCode(foreign.body)]).toEqual([412, "precondition_failed"]);
      const stale = await put(marta, "/api/v1/sla/policies/urgent", ok, '"sla-policy.urgent.0"');
      expect([stale.status, errorCode(stale.body)]).toEqual([409, "version_conflict"]);
      expect(stale.body.latest.current.version).toBe(1);
      const luis = await signIn("luis");
      const lead = await put(luis, "/api/v1/sla/policies/urgent", ok, '"sla-policy.urgent.1"');
      expect([lead.status, errorCode(lead.body)]).toEqual([403, "forbidden"]);
      expect(await count(Collections.slaPolicies, { tenantId: ACME_ID })).toBe(4);
    });
  });

  describe("ticket snapshot", () => {
    it("a new ticket gets the current versions and due times counted in business minutes", async () => {
      const before = Date.now();
      const id = await newTicket();
      const ana = await signIn("ana");
      const sla = (await ticketSla(ana, id))!;
      expect(sla).toMatchObject({ priority: "normal", policyVersion: 1, calendarVersion: 1, firstResponseMins: 480, resolutionMins: 2880 });
      const startedAt = new Date(sla.startedAt);
      expect(startedAt.getTime()).toBeGreaterThanOrEqual(before);
      const calendar = SlaCalendarInputSchema.parse(DEMO_CALENDARS["acme-cloud"]);
      expect(sla.firstResponseDueAt).toBe(addBusinessMinutes(calendar, startedAt, 480).toISOString());
      expect(sla.resolutionDueAt).toBe(addBusinessMinutes(calendar, startedAt, 2880).toISOString());

      const created = await db.collection(Collections.ticketEvents).findOne({ ticketId: new ObjectId(id), type: "ticket.created" });
      expect(created!.payload.sla).toEqual({ priority: "normal", policyVersion: 1, calendarVersion: 1 });
    });

    it("policy and calendar changes never rewrite existing tickets; new tickets get the new versions", async () => {
      const earlier = await newTicket();
      const ana = await signIn("ana");
      const before = await ticketSla(ana, earlier);

      const marta = await signIn("marta");
      expect((await put(marta, "/api/v1/sla/calendar", NEW_HOURS, '"sla-calendar.1"')).status).toBe(201);
      expect((await put(marta, "/api/v1/sla/policies/normal", { firstResponseMins: 90, resolutionMins: 600 }, '"sla-policy.normal.1"')).status).toBe(201);

      expect(await ticketSla(ana, earlier)).toEqual(before);
      const later = (await ticketSla(ana, await newTicket()))!;
      expect(later).toMatchObject({ policyVersion: 2, calendarVersion: 2, firstResponseMins: 90, resolutionMins: 600 });
    });

    it("starts without SLA terms when the workspace has no calendar or no policy for the priority", async () => {
      await db.collection(Collections.slaCalendars).deleteMany({ tenantId: GLOBEX_ID });
      const tomas = await signIn("tomas", "globex-hosting");
      expect(await ticketSla(tomas, await newTicket(INBOX.globex))).toBeNull();

      await db.collection(Collections.slaPolicies).deleteMany({ tenantId: ACME_ID, priority: "normal" });
      const ana = await signIn("ana");
      expect(await ticketSla(ana, await newTicket())).toBeNull();
    });

    it("a stored calendar the engine can no longer use does not lose the email", async () => {
      await db.collection(Collections.slaCalendars).updateOne({ tenantId: ACME_ID, version: 1 }, { $set: { timeZone: "Mars/Olympus_Mons" } });
      const ana = await signIn("ana");
      expect(await ticketSla(ana, await newTicket())).toBeNull();
    });
  });
});
