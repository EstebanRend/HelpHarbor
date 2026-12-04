import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  AssigneeListResponseSchema,
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  IDEMPOTENCY_KEY_HEADER,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  SessionResponseSchema,
  TicketDetailSchema,
  TicketReplyResultSchema,
  TicketTimelineResponseSchema,
  VersionConflictLatestSchema,
  type InboundEmailInput,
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
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";

const PASSWORD = "replies travel both ways";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const ACME = "acme-cloud@inbound.helpharbor.example";

const TICKET_COLLECTIONS = [
  Collections.counters,
  Collections.customers,
  Collections.tickets,
  Collections.messages,
  Collections.ticketEvents,
  Collections.outboxEvents,
];

const demo = (prefix: string) => {
  const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
  if (!user) throw new Error(`no demo user ${prefix}`);
  return user;
};

interface Staff {
  agent: TestAgent;
  csrf: string;
  userId: string;
}

let seq = 0;
const nextKey = () => `draft-${Date.now()}-${++seq}`;

describe("ticket replies, notes, status and assignment (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_commands_test");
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
      TICKET_REOPEN_WINDOW_DAYS: "7",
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
    for (const name of TICKET_COLLECTIONS) await db.collection(name).deleteMany({});
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;
  const ticketDoc = (id: string) => db.collection<TicketDoc>(Collections.tickets).findOne({ _id: new ObjectId(id) });
  const count = (name: string, filter: object = {}) => db.collection(name).countDocuments(filter);

  async function newTicket(overrides: Partial<InboundEmailInput> = {}): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<c${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: "dana.pike@northwind.example", name: "Dana Pike" },
      to: ACME,
      subject: "Invoice question",
      text: "Where can I download last month's invoice?",
      sentAt: new Date(Date.now() - 60_000).toISOString(),
      ...overrides,
    });
    const res = await request(app.getHttpServer())
      .post("/api/v1/inbound/email")
      .set("Content-Type", "application/json")
      .set(INBOUND_SIGNATURE_HEADER, signInboundRequest(SECRET, raw))
      .send(raw)
      .expect(201);
    return InboundEmailResultSchema.parse(res.body).ticketId;
  }

  async function signIn(prefix: string, tenantSlug = "acme-cloud"): Promise<Staff> {
    const agent = request.agent(app.getHttpServer());
    const res = await agent
      .post("/api/v1/auth/login")
      .set("Origin", WEB_ORIGIN)
      .send({ email: demo(prefix).email, password: PASSWORD, tenantSlug })
      .expect(200);
    const session = SessionResponseSchema.parse(res.body);
    return { agent, csrf: session.csrfToken, userId: session.user.id };
  }

  async function load(staff: Staff, id: string): Promise<{ detail: TicketDetail; etag: string }> {
    const res = await staff.agent.get(`/api/v1/tickets/${id}`).expect(200);
    return { detail: TicketDetailSchema.parse(res.body), etag: String(res.headers.etag) };
  }

  function reply(staff: Staff, id: string, etag: string | undefined, body: object, key: string | null = nextKey()) {
    let req = staff.agent
      .post(`/api/v1/tickets/${id}/messages`)
      .set("Origin", WEB_ORIGIN)
      .set(CSRF_HEADER_NAME, staff.csrf);
    if (etag !== undefined) req = req.set("If-Match", etag);
    if (key !== null) req = req.set(IDEMPOTENCY_KEY_HEADER, key);
    return req.send(body);
  }

  function patch(staff: Staff, id: string, etag: string | undefined, body: object) {
    let req = staff.agent.patch(`/api/v1/tickets/${id}`).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (etag !== undefined) req = req.set("If-Match", etag);
    return req.send(body);
  }

  async function timeline(staff: Staff, id: string) {
    const res = await staff.agent.get(`/api/v1/tickets/${id}/events`).expect(200);
    return TicketTimelineResponseSchema.parse(res.body).events;
  }

  describe("replies and internal notes", () => {
    it("sends a public reply: new → open, first response recorded, history and outbox written", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);

      const res = await reply(ana, id, etag, { kind: "public", bodyText: "  You can find it under Billing → Invoices.\r\n" });
      expect(res.status).toBe(201);
      const result = TicketReplyResultSchema.parse(res.body);
      expect(result.replayed).toBe(false);
      expect(result.message).toMatchObject({
        kind: "public",
        direction: "outbound",
        authorType: "agent",
        authorName: "Ana Gómez",
        subject: "Re: Invoice question",
        bodyText: "You can find it under Billing → Invoices.",
      });
      expect(result.ticket).toMatchObject({ status: "open", version: 2, messageCount: 2 });
      expect(result.ticket.firstRespondedAt).not.toBeNull();
      expect(res.headers.etag).toBe(`"${id}.2"`);

      const events = await timeline(ana, id);
      expect(events.map((e) => e.type)).toEqual([
        "ticket.created",
        "message.received",
        "message.sent",
        "ticket.status_changed",
      ]);
      expect(events[2]).toMatchObject({ actor: { type: "user", name: "Ana Gómez" }, messageId: result.message.id });
      expect(events[3]).toMatchObject({ from: "new", to: "open", reason: "agent_replied" });
      expect(events[0]!.actor).toMatchObject({ type: "customer", name: "Dana Pike" });
      expect(await count(Collections.outboxEvents, { aggregateId: new ObjectId(id), type: "message.created" })).toBe(2);
    });

    it("adds an internal note without touching status or the first-response time", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);

      const res = await reply(ana, id, etag, { kind: "internal", bodyText: "Customer is on the legacy plan." });
      expect(res.status).toBe(201);
      const result = TicketReplyResultSchema.parse(res.body);
      expect(result.message).toMatchObject({ kind: "internal", subject: "" });
      expect(result.ticket).toMatchObject({ status: "new", firstRespondedAt: null, version: 2 });
      expect((await timeline(ana, id)).at(-1)?.type).toBe("note.added");
    });

    it("sends and sets a status in one step, and refuses an invalid one without storing the message", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);

      const bad = await reply(ana, id, etag, { kind: "public", bodyText: "Hello", statusAfter: "closed" });
      expect(bad.status).toBe(409);
      expect(errorCode(bad.body)).toBe("invalid_transition");
      expect(await count(Collections.messages, { authorType: "agent" })).toBe(0);

      const ok = await reply(ana, id, etag, { kind: "public", bodyText: "Could you send the invoice number?", statusAfter: "pending_customer" });
      expect(ok.status).toBe(201);
      expect(TicketReplyResultSchema.parse(ok.body).ticket.status).toBe("pending_customer");
    });

    it("needs If-Match and an Idempotency-Key, and validates the body", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);

      const noIfMatch = await reply(ana, id, undefined, { kind: "public", bodyText: "Hi" });
      expect([noIfMatch.status, errorCode(noIfMatch.body)]).toEqual([428, "precondition_required"]);
      for (const unusable of ["*", `W/${etag}`, `"${new ObjectId().toHexString()}.1"`, `${etag}, ${etag}`]) {
        const res = await reply(ana, id, unusable, { kind: "public", bodyText: "Hi" });
        expect([res.status, errorCode(res.body)]).toEqual([412, "precondition_failed"]);
      }
      const noKey = await reply(ana, id, etag, { kind: "public", bodyText: "Hi" }, null);
      expect([noKey.status, errorCode(noKey.body)]).toEqual([400, "idempotency_key_required"]);
      const badKey = await reply(ana, id, etag, { kind: "public", bodyText: "Hi" }, "short");
      expect([badKey.status, errorCode(badKey.body)]).toEqual([400, "validation_failed"]);
      const blank = await reply(ana, id, etag, { kind: "public", bodyText: " \n " });
      expect([blank.status, errorCode(blank.body)]).toEqual([400, "validation_failed"]);
      const smuggled = await reply(ana, id, etag, { kind: "public", bodyText: "Hi", authorName: "CEO" });
      expect([smuggled.status, errorCode(smuggled.body)]).toEqual([400, "validation_failed"]);
      expect(await count(Collections.messages, { authorType: "agent" })).toBe(0);
    });

    it("returns the stored result for a retried key and refuses the key for a different message", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);
      const key = nextKey();

      const first = await reply(ana, id, etag, { kind: "public", bodyText: "On it." }, key);
      expect(first.status).toBe(201);
      // The retry still carries the old ETag; the key alone identifies it as the same send.
      const retry = await reply(ana, id, etag, { kind: "public", bodyText: "On it." }, key);
      expect(retry.status).toBe(200);
      expect(retry.headers["idempotent-replayed"]).toBe("true");
      const replayed = TicketReplyResultSchema.parse(retry.body);
      expect(replayed.replayed).toBe(true);
      expect(replayed.message.id).toBe(TicketReplyResultSchema.parse(first.body).message.id);

      const reused = await reply(ana, id, `"${id}.2"`, { kind: "public", bodyText: "Something else" }, key);
      expect([reused.status, errorCode(reused.body)]).toEqual([409, "idempotency_key_reused"]);
      expect(await count(Collections.messages, { authorType: "agent" })).toBe(1);
      expect((await ticketDoc(id))?.version).toBe(2);
    });

    it("sends exactly one message when the same key is retried concurrently", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const { etag } = await load(ana, id);
      const key = nextKey();

      const results = await Promise.all(
        Array.from({ length: 6 }, () => reply(ana, id, etag, { kind: "public", bodyText: "Fixed now." }, key)),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 200, 201]);
      const ids = new Set(results.map((r) => TicketReplyResultSchema.parse(r.body).message.id));
      expect(ids.size).toBe(1);
      expect(await count(Collections.messages, { authorType: "agent" })).toBe(1);
    });

    it("answers a stale version with 409 and the latest ticket and messages", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const pedro = await signIn("pedro");
      const { etag } = await load(ana, id);

      expect((await reply(pedro, id, etag, { kind: "public", bodyText: "Pedro here, looking into it." })).status).toBe(201);
      const stale = await reply(ana, id, etag, { kind: "public", bodyText: "Ana here, looking into it." });
      expect([stale.status, errorCode(stale.body)]).toEqual([409, "version_conflict"]);
      const latest = VersionConflictLatestSchema.parse((stale.body as { latest: unknown }).latest);
      expect(latest.ticket.version).toBe(2);
      expect(latest.messages.map((m) => m.authorName)).toEqual(["Dana Pike", "Pedro Lara"]);
      expect(await count(Collections.messages, { authorName: "Ana Gómez" })).toBe(0);
    });

    it("keeps other workspaces' tickets invisible and agents of other roles within their permissions", async () => {
      const id = await newTicket();
      const tomas = await signIn("tomas", "globex-hosting");
      const res = await reply(tomas, id, `"${id}.1"`, { kind: "internal", bodyText: "Not my ticket" });
      expect([res.status, errorCode(res.body)]).toEqual([404, "not_found"]);
      const patched = await patch(tomas, id, `"${id}.1"`, { priority: "urgent" });
      expect([patched.status, errorCode(patched.body)]).toEqual([404, "not_found"]);
      expect((await ticketDoc(id))?.version).toBe(1);

      const ana = await signIn("ana");
      const noCsrf = await ana.agent
        .post(`/api/v1/tickets/${id}/messages`)
        .set("If-Match", `"${id}.1"`)
        .set(IDEMPOTENCY_KEY_HEADER, nextKey())
        .send({ kind: "public", bodyText: "Hi" });
      expect([noCsrf.status, errorCode(noCsrf.body)]).toEqual([403, "csrf_token_invalid"]);
    });
  });

  describe("status machine", () => {
    it("walks new → open → pending → on hold → solved → reopened → solved → closed, each with history", async () => {
      const id = await newTicket();
      const luis = await signIn("luis");
      let { etag } = await load(luis, id);
      for (const status of ["open", "pending_customer", "on_hold", "solved", "open", "solved", "closed"] as const) {
        const res = await patch(luis, id, etag, { status });
        expect([res.status, TicketDetailSchema.parse(res.body).status]).toEqual([200, status]);
        etag = String(res.headers.etag);
      }
      const changes = (await timeline(luis, id)).filter((e) => e.type === "ticket.status_changed");
      expect(changes.map((e) => `${e.from}→${e.to}`)).toEqual([
        "new→open", "open→pending_customer", "pending_customer→on_hold", "on_hold→solved",
        "solved→open", "open→solved", "solved→closed",
      ]);
      expect(changes[4]?.reason).toBe("reopened_by_agent");
      const closed = TicketDetailSchema.parse((await luis.agent.get(`/api/v1/tickets/${id}`)).body);
      expect(closed.allowedStatuses).toEqual([]);
    });

    it("refuses moves outside the machine and any change to a closed ticket", async () => {
      const id = await newTicket();
      const luis = await signIn("luis");
      const { etag, detail } = await load(luis, id);
      expect(detail.allowedStatuses).toEqual(["open", "pending_customer", "on_hold", "solved"]);

      const toClosed = await patch(luis, id, etag, { status: "closed" });
      expect([toClosed.status, errorCode(toClosed.body)]).toEqual([409, "invalid_transition"]);
      const toNew = await patch(luis, id, etag, { status: "new" });
      expect(toNew.status).toBe(200); // already new: nothing to change
      expect((await ticketDoc(id))?.version).toBe(1);

      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(id) }, { $set: { status: "closed" } });
      for (const body of [{ status: "open" }, { priority: "high" }, { assigneeId: null }]) {
        const res = await patch(luis, id, etag, body);
        expect([res.status, errorCode(res.body)]).toEqual([409, "ticket_closed"]);
      }
      const note = await reply(luis, id, etag, { kind: "internal", bodyText: "Too late" });
      expect([note.status, errorCode(note.body)]).toEqual([409, "ticket_closed"]);
    });

    it("reopens a solved ticket only inside the reopen window", async () => {
      const id = await newTicket();
      const luis = await signIn("luis");
      const solved = await patch(luis, id, (await load(luis, id)).etag, { status: "solved" });
      const etag = String(solved.headers.etag);

      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(id) }, { $set: { solvedAt: eightDaysAgo } });
      expect((await load(luis, id)).detail.allowedStatuses).toEqual(["closed"]);
      const late = await patch(luis, id, etag, { status: "open" });
      expect([late.status, errorCode(late.body)]).toEqual([409, "reopen_window_expired"]);

      const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(id) }, { $set: { solvedAt: sixDaysAgo } });
      expect((await patch(luis, id, etag, { status: "open" })).status).toBe(200);
    });
  });

  describe("assignment and priority", () => {
    it("lets an agent take and release a ticket, but not hand it to someone else", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      let { etag } = await load(ana, id);

      const take = await patch(ana, id, etag, { assigneeId: ana.userId });
      expect(TicketDetailSchema.parse(take.body).assigneeId).toBe(ana.userId);
      etag = String(take.headers.etag);

      const handOff = await patch(ana, id, etag, { assigneeId: demo("pedro")._id });
      expect([handOff.status, errorCode(handOff.body)]).toEqual([403, "forbidden"]);

      const release = await patch(ana, id, etag, { assigneeId: null });
      expect(TicketDetailSchema.parse(release.body).assigneeId).toBeNull();

      const pedro = await signIn("pedro");
      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(id) }, { $set: { assigneeId: new ObjectId(ana.userId) } });
      const snatch = await patch(pedro, id, `"${id}.3"`, { assigneeId: pedro.userId });
      expect([snatch.status, errorCode(snatch.body)]).toEqual([403, "forbidden"]);
    });

    it("lets a lead assign to a teammate, refuses non-members, and records every change", async () => {
      const id = await newTicket();
      const luis = await signIn("luis");
      const { etag } = await load(luis, id);

      const outsider = await patch(luis, id, etag, { assigneeId: demo("tomas")._id });
      expect([outsider.status, errorCode(outsider.body)]).toEqual([422, "invalid_assignee"]);

      const res = await patch(luis, id, etag, { assigneeId: demo("pedro")._id, priority: "urgent", status: "open" });
      expect(res.status).toBe(200);
      expect(TicketDetailSchema.parse(res.body)).toMatchObject({
        assigneeId: demo("pedro")._id,
        priority: "urgent",
        status: "open",
        version: 2,
      });
      const events = (await timeline(luis, id)).slice(2);
      expect(events.map((e) => [e.type, e.from, e.to])).toEqual([
        ["ticket.assigned", null, demo("pedro")._id],
        ["ticket.priority_changed", "normal", "urgent"],
        ["ticket.status_changed", "new", "open"],
      ]);
      expect(events.every((e) => e.actor.name === "Luis Ortega")).toBe(true);

      const stale = await patch(luis, id, etag, { priority: "low" });
      expect([stale.status, errorCode(stale.body)]).toEqual([409, "version_conflict"]);
      const empty = await patch(luis, id, `"${id}.2"`, {});
      expect([empty.status, errorCode(empty.body)]).toEqual([400, "validation_failed"]);
    });

    it("lists assignees without emails for every role", async () => {
      const ana = await signIn("ana");
      const res = await ana.agent.get("/api/v1/tenant/assignees").expect(200);
      const { assignees } = AssigneeListResponseSchema.parse(res.body);
      expect(assignees.map((a) => a.displayName)).toEqual(["Ana Gómez", "Luis Ortega", "Marta Ruiz", "Pedro Lara"]);
      expect(JSON.stringify(res.body)).not.toContain("@");
    });
  });
});
