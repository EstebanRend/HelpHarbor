import { Controller, Get, type INestApplication, Module } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  SessionResponseSchema,
} from "@helpharbor/contracts";
import { MongoClient } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { RATE_LIMIT_CLOCK } from "../src/rate-limit/rate-limit.guard";
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { seedDemoSla } from "../src/seed/demo-sla";

const PASSWORD = "limits keep the lights on";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const START = new Date("2026-12-16T10:00:00.000Z");

/** A route someone forgot to give an access rule. */
@Controller({ path: "probe-undeclared", version: "1" })
class UndeclaredController {
  @Get()
  read(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [UndeclaredController] })
class UndeclaredModule {}

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

let address = 0;
/** A fresh documentation address (TEST-NET-3), sent as the one trusted forwarding hop. */
const nextAddress = () => `203.0.113.${(address += 1)}`;

describe("rate limits, AI budgets, deny-by-default and trace context", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let app: INestApplication;
  let now = new Date(START);

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_limits_test");
    client = await new MongoClient(uri).connect();
    const db = client.db();
    await ensureCollections(db);
    await seedDemoIdentities(db, PASSWORD, new PasswordService());
    await seedDemoSla(db);
    const config = loadConfig({
      NODE_ENV: "test",
      MONGODB_URI: uri,
      REDIS_URL: "redis://localhost:6379",
      WEB_ORIGIN,
      INBOUND_WEBHOOK_SECRET: SECRET,
      TRUST_PROXY_HOPS: "1",
      RATE_LIMIT_LOGIN_PER_MINUTE: "4",
      RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT: "2",
      RATE_LIMIT_WRITES_PER_MINUTE: "10",
      RATE_LIMIT_INBOUND_PER_MINUTE: "50",
      AI_REQUESTS_PER_MINUTE: "3",
      AI_DAILY_REQUEST_BUDGET: "5",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule, UndeclaredModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .overrideProvider(RATE_LIMIT_CLOCK)
      .useValue(() => now)
      .compile();
    app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  const errorBody = (body: unknown) => ErrorEnvelopeSchema.parse(body).error;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  const login = (agent: TestAgent, prefix: string, password: string, from: string, tenantSlug?: string) =>
    agent
      .post("/api/v1/auth/login")
      .set("Origin", WEB_ORIGIN)
      .set("X-Forwarded-For", from)
      .send({ email: demo(prefix).email, password, ...(tenantSlug ? { tenantSlug } : {}) });

  async function signIn(prefix: string, tenantSlug?: string): Promise<{ agent: TestAgent; csrf: string }> {
    const agent = request.agent(app.getHttpServer());
    const res = await login(agent, prefix, PASSWORD, nextAddress(), tenantSlug).expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  let seq = 0;
  async function newTicket(inbox: string): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<limits${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: `dana.pike${seq}@northwind.example`, name: "Dana Pike" },
      to: inbox,
      subject: "Cannot sign in to the dashboard",
      text: "Hello, the dashboard keeps saying my password is wrong.",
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

  describe("sign-in", () => {
    it("limits attempts per client address and says when to retry", async () => {
      const from = "198.51.100.7";
      for (let i = 0; i < 4; i += 1) await login(request.agent(app.getHttpServer()), "pedro", PASSWORD, from).expect(200);
      const refused = await login(request.agent(app.getHttpServer()), "pedro", PASSWORD, from).expect(429);
      expect(errorBody(refused.body).code).toBe("rate_limited");
      expect(Number(refused.headers["retry-after"])).toBeGreaterThan(0);
      expect(Number(refused.headers["retry-after"])).toBeLessThanOrEqual(60);
      expect(refused.body.retryAfterSeconds).toBe(Number(refused.headers["retry-after"]));
      // Another address is not affected, and the window ends.
      await login(request.agent(app.getHttpServer()), "pedro", PASSWORD, "198.51.100.8").expect(200);
      advance(61_000);
      await login(request.agent(app.getHttpServer()), "pedro", PASSWORD, from).expect(200);
    });

    it("stops checking passwords for an account after repeated failures, from any address", async () => {
      const agent = request.agent(app.getHttpServer());
      for (let i = 0; i < 2; i += 1) {
        const res = await login(agent, "rosa", "not the password", nextAddress()).expect(401);
        expect(errorBody(res.body).code).toBe("invalid_credentials");
      }
      const throttled = await login(agent, "rosa", PASSWORD, nextAddress()).expect(429);
      expect(errorBody(throttled.body).code).toBe("login_throttled");
      expect(JSON.stringify(throttled.body)).not.toContain("rosa");
      // Other accounts sign in normally; the account itself after the window.
      await login(agent, "omar", PASSWORD, nextAddress()).expect(200);
      advance(15 * 60_000 + 1000);
      await login(agent, "rosa", PASSWORD, nextAddress()).expect(200);
    });

    it("does not count successful sign-ins as failures", async () => {
      for (let i = 0; i < 3; i += 1) await login(request.agent(app.getHttpServer()), "kenji", PASSWORD, nextAddress()).expect(200);
      await login(request.agent(app.getHttpServer()), "kenji", "wrong", nextAddress()).expect(401);
      await login(request.agent(app.getHttpServer()), "kenji", PASSWORD, nextAddress()).expect(200);
    });
  });

  it("limits writes per signed-in user, not reads", async () => {
    advance(61_000);
    const luis = await signIn("luis", "acme-cloud");
    const switchTenant = () =>
      luis.agent.post("/api/v1/auth/switch-tenant").set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, luis.csrf).send({ tenantSlug: "acme-cloud" });
    for (let i = 0; i < 10; i += 1) expect((await switchTenant()).status).toBe(200);
    const refused = await switchTenant();
    expect(refused.status).toBe(429);
    expect(errorBody(refused.body).code).toBe("rate_limited");
    for (let i = 0; i < 15; i += 1) await luis.agent.get("/api/v1/tickets").expect(200);
    // Someone else's writes have their own window.
    const marta = await signIn("marta", "acme-cloud");
    await marta.agent.post("/api/v1/auth/switch-tenant").set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, marta.csrf).send({ tenantSlug: "acme-cloud" }).expect(200);
  });

  it("applies a per-workspace AI rate and daily budget, refused before any work is done", async () => {
    advance(61_000);
    const ticketId = await newTicket("acme-cloud@inbound.helpharbor.example");
    const ana = await signIn("ana", "acme-cloud");
    const pedro = await signIn("pedro", "acme-cloud");
    const draft = (who: { agent: TestAgent; csrf: string }, id = ticketId) =>
      who.agent.post(`/api/v1/tickets/${id}/ai/drafts`).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, who.csrf).send();
    const drafts = async (id = ticketId) => (await ana.agent.get(`/api/v1/tickets/${id}/ai/drafts`).expect(200)).body.drafts.length as number;

    // Three per minute per workspace, whoever asks.
    expect((await draft(ana)).status).toBe(201);
    expect((await draft(pedro)).status).toBe(201);
    expect((await draft(ana)).status).toBe(201);
    const fast = await draft(pedro);
    expect(fast.status).toBe(429);
    expect(errorBody(fast.body).code).toBe("rate_limited");
    expect(await drafts()).toBe(3);

    // Another workspace has its own budget.
    const globexTicket = await newTicket("globex-hosting@inbound.helpharbor.example");
    const tomas = await signIn("tomas", "globex-hosting");
    expect((await draft(tomas, globexTicket)).status).toBe(201);

    // Five per UTC day: two more, then the budget is used up until midnight.
    advance(61_000);
    expect((await draft(ana)).status).toBe(201);
    expect((await draft(ana)).status).toBe(201);
    advance(61_000);
    const spent = await draft(ana);
    expect(spent.status).toBe(429);
    expect(errorBody(spent.body).code).toBe("ai_budget_exhausted");
    const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
    expect(spent.body.retryAfterSeconds).toBe(Math.ceil((midnight - now.getTime()) / 1000));
    expect(await drafts()).toBe(5);
    // Reading suggestions is never limited.
    await ana.agent.get(`/api/v1/tickets/${ticketId}/ai/triage`).expect(200);

    now = new Date(midnight + 1000);
    expect((await draft(ana)).status).toBe(201);
  });

  it("refuses a route that declares no access rule, to every role", async () => {
    await request(app.getHttpServer()).get("/api/v1/probe-undeclared").expect(401);
    const marta = await signIn("marta", "acme-cloud");
    const res = await marta.agent.get("/api/v1/probe-undeclared").expect(403);
    expect(errorBody(res.body).code).toBe("forbidden");
    await marta.agent.get("/api/v1/tenant").expect(200);
  });

  describe("trace context", () => {
    const incoming = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

    it("joins the caller's trace with a span of its own", async () => {
      const res = await request(app.getHttpServer()).get("/api/v1/health").set("traceparent", incoming).expect(200);
      const [version, traceId, spanId, flags] = String(res.headers.traceresponse).split("-");
      expect([version, traceId, flags]).toEqual(["00", "4bf92f3577b34da6a3ce929d0e0e4736", "01"]);
      expect(spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(spanId).not.toBe("00f067aa0ba902b7");
    });

    it("starts a new trace for a missing or malformed header", async () => {
      const a = await request(app.getHttpServer()).get("/api/v1/health").set("traceparent", "00-zz-00f067aa0ba902b7-01").expect(200);
      const b = await request(app.getHttpServer()).get("/api/v1/health").expect(200);
      expect(String(a.headers.traceresponse)).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(String(a.headers.traceresponse).split("-")[1]).not.toBe(String(b.headers.traceresponse).split("-")[1]);
    });
  });
});
