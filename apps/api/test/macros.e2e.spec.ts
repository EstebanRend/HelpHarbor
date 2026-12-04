import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  IDEMPOTENCY_KEY_HEADER,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  MacroListResponseSchema,
  MacroRenderSchema,
  MacroSchema,
  SessionResponseSchema,
  TicketDetailSchema,
  TicketReplyResultSchema,
  type InboundEmailInput,
} from "@helpharbor/contracts";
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
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { seedDemoMacros } from "../src/seed/demo-macros";

const PASSWORD = "templates with care";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const INBOX = { acme: "acme-cloud@inbound.helpharbor.example", globex: "globex-hosting@inbound.helpharbor.example" };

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

describe("macros (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_macros_test");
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
    await db.collection(Collections.macros).deleteMany({});
    await seedDemoMacros(db);
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;
  const count = (name: string, filter: object = {}) => db.collection(name).countDocuments(filter);

  async function newTicket(inbox = INBOX.acme, overrides: Partial<InboundEmailInput> = {}): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<m${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: `dana.pike${seq}@northwind.example`, name: "Dana Pike" },
      to: inbox,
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
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  async function list(staff: Staff) {
    const res = await staff.agent.get("/api/v1/macros").expect(200);
    return MacroListResponseSchema.parse(res.body).macros;
  }

  function write(staff: Staff, method: "post" | "put" | "delete", path: string, body?: object, ifMatch?: string) {
    let req = staff.agent[method](path).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (ifMatch !== undefined) req = req.set("If-Match", ifMatch);
    return body === undefined ? req.send() : req.send(body);
  }

  function render(staff: Staff, ticketId: string, macroId: string) {
    return staff.agent.get(`/api/v1/tickets/${ticketId}/macros/${macroId}/render`);
  }

  async function macroNamed(staff: Staff, name: string) {
    const macro = (await list(staff)).find((m) => m.name === name);
    if (!macro) throw new Error(`no macro ${name}`);
    return macro;
  }

  describe("managing macros", () => {
    it("lists the workspace's macros by name for every role, and only that workspace's", async () => {
      const ana = await signIn("ana");
      const macros = await list(ana);
      expect(macros.map((m) => m.name)).toEqual(["Escalated to engineering", "Invoice download steps", "Resolved, closing the loop"]);
      expect(macros[1]).toMatchObject({ kind: "public", statusAfter: "pending_customer", version: 1 });
      expect(macros[1]!.variables).toEqual(["customer.firstName", "agent.name", "workspace.name"]);

      const tomas = await signIn("tomas", "globex-hosting");
      const globex = await list(tomas);
      expect(globex).toHaveLength(3);
      expect(globex.map((m) => m.id)).not.toContain(macros[0]!.id);
    });

    it("lets leads and admins create macros; agents get 403 and nothing is stored", async () => {
      const body = { name: "Password reset", bodyText: "Hi {{customer.firstName}}, use the reset link on the sign-in page." };
      const ana = await signIn("ana");
      const refused = await write(ana, "post", "/api/v1/macros", body);
      expect([refused.status, errorCode(refused.body)]).toEqual([403, "forbidden"]);

      const luis = await signIn("luis");
      const created = await write(luis, "post", "/api/v1/macros", body);
      expect(created.status).toBe(201);
      const macro = MacroSchema.parse(created.body);
      expect(macro).toMatchObject({ name: "Password reset", kind: "public", statusAfter: null, version: 1, variables: ["customer.firstName"] });
      expect(created.headers.etag).toBe(`"${macro.id}.1"`);
      expect(await count(Collections.macros, { name: "Password reset" })).toBe(1);

      const marta = await signIn("marta");
      const twin = await write(marta, "post", "/api/v1/macros", { ...body, name: "  password   RESET " });
      expect([twin.status, errorCode(twin.body)]).toEqual([409, "macro_name_taken"]);
    });

    it("refuses broken templates, unknown fields and 'new' as a status, naming the problem", async () => {
      const luis = await signIn("luis");
      const unknown = await write(luis, "post", "/api/v1/macros", { name: "Bad", bodyText: "Hi {{customer.email}}" });
      expect([unknown.status, errorCode(unknown.body)]).toEqual([400, "validation_failed"]);
      expect(ErrorEnvelopeSchema.parse(unknown.body).error.details?.[0]?.message).toBe(
        "unknown variable 'customer.email' (at character 4)",
      );
      for (const body of [
        { name: "Bad", bodyText: "Hi {{customer.name" },
        { name: "Bad", bodyText: "Hi", statusAfter: "new" },
        { name: "Bad", bodyText: "Hi", tenantId: "6741a0000000000000000002" },
      ]) {
        const res = await write(luis, "post", "/api/v1/macros", body);
        expect([res.status, errorCode(res.body)]).toEqual([400, "validation_failed"]);
      }
      expect(await count(Collections.macros, { name: "Bad" })).toBe(0);
    });

    it("edits and deletes only with the current version; a stale edit gets the latest macro back", async () => {
      const luis = await signIn("luis");
      const marta = await signIn("marta");
      const macro = await macroNamed(luis, "Escalated to engineering");
      const path = `/api/v1/macros/${macro.id}`;
      const body = { name: macro.name, bodyText: "Escalated #{{ticket.number}}. — {{agent.firstName}}", kind: "internal", statusAfter: "on_hold" };

      expect([(await write(luis, "put", path, body)).status]).toEqual([428]);
      expect([(await write(luis, "put", path, body, `"${macro.id}"`)).status]).toEqual([412]);

      const edited = await write(marta, "put", path, body, `"${macro.id}.1"`);
      expect([edited.status, MacroSchema.parse(edited.body).version, edited.headers.etag]).toEqual([200, 2, `"${macro.id}.2"`]);

      const stale = await write(luis, "put", path, { ...body, bodyText: "Mine" }, `"${macro.id}.1"`);
      expect([stale.status, errorCode(stale.body)]).toEqual([409, "version_conflict"]);
      expect(MacroSchema.parse((stale.body as { latest: unknown }).latest)).toMatchObject({ version: 2, variables: ["ticket.number", "agent.firstName"] });

      const renamed = await write(luis, "put", path, { ...body, name: "Invoice download steps" }, `"${macro.id}.2"`);
      expect([renamed.status, errorCode(renamed.body)]).toEqual([409, "macro_name_taken"]);

      const staleDelete = await write(luis, "delete", path, undefined, `"${macro.id}.1"`);
      expect([staleDelete.status, errorCode(staleDelete.body)]).toEqual([409, "version_conflict"]);
      expect((await write(luis, "delete", path, undefined, `"${macro.id}.2"`)).status).toBe(204);
      expect((await luis.agent.get(path)).status).toBe(404);
      expect((await write(luis, "delete", path, undefined, `"${macro.id}.2"`)).status).toBe(404);
    });

    it("hides other workspaces' macros behind 404 for reads, edits and deletes", async () => {
      const acmeMacro = await macroNamed(await signIn("luis"), "Invoice download steps");
      const hugo = await signIn("hugo", "globex-hosting");
      const path = `/api/v1/macros/${acmeMacro.id}`;
      expect((await hugo.agent.get(path)).status).toBe(404);
      const body = { name: "Hijacked", bodyText: "x" };
      expect((await write(hugo, "put", path, body, `"${acmeMacro.id}.1"`)).status).toBe(404);
      expect((await write(hugo, "delete", path, undefined, `"${acmeMacro.id}.1"`)).status).toBe(404);
      expect((await hugo.agent.get("/api/v1/macros/not-an-id")).status).toBe(404);
      expect(await count(Collections.macros, { _id: new ObjectId(acmeMacro.id), version: 1 })).toBe(1);
    });
  });

  describe("rendering for a ticket", () => {
    it("fills the variables from the ticket, customer, agent and workspace, and writes nothing", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const macro = await macroNamed(ana, "Invoice download steps");
      const before = await Promise.all([Collections.messages, Collections.ticketEvents, Collections.outboxEvents].map((c) => count(c)));

      const res = await render(ana, id, macro.id);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const rendered = MacroRenderSchema.parse(res.body);
      expect(rendered).toMatchObject({ macroId: macro.id, macroVersion: 1, kind: "public", statusAfter: "pending_customer", statusAfterAllowed: true });
      expect(rendered.bodyText.startsWith("Hi Dana,\n\n")).toBe(true);
      expect(rendered.bodyText.endsWith("Ana Gómez\nAcme Cloud support")).toBe(true);
      expect(rendered.bodyText).not.toContain("{{");

      const after = await Promise.all([Collections.messages, Collections.ticketEvents, Collections.outboxEvents].map((c) => count(c)));
      expect(after).toEqual(before);
      expect(TicketDetailSchema.parse((await ana.agent.get(`/api/v1/tickets/${id}`)).body).version).toBe(1);
    });

    it("is sent through the normal reply command, so the stored message is the reviewed text", async () => {
      const id = await newTicket();
      const ana = await signIn("ana");
      const macro = await macroNamed(ana, "Invoice download steps");
      const rendered = MacroRenderSchema.parse((await render(ana, id, macro.id)).body);
      const sent = await ana.agent
        .post(`/api/v1/tickets/${id}/messages`)
        .set("Origin", WEB_ORIGIN)
        .set(CSRF_HEADER_NAME, ana.csrf)
        .set("If-Match", `"${id}.1"`)
        .set(IDEMPOTENCY_KEY_HEADER, `macro-${seq}-${Date.now()}`)
        .send({ kind: rendered.kind, bodyText: rendered.bodyText, statusAfter: rendered.statusAfter ?? undefined });
      expect(sent.status).toBe(201);
      const result = TicketReplyResultSchema.parse(sent.body);
      expect(result.message.bodyText).toBe(rendered.bodyText);
      expect(result.ticket.status).toBe("pending_customer");
    });

    it("inserts customer-supplied names and subjects as text, never as further variables", async () => {
      const id = await newTicket(INBOX.acme, {
        from: { email: "trick@northwind.example", name: "{{agent.name}}" },
        subject: "{{ workspace.name }} <b>bold</b>",
      });
      const luis = await signIn("luis");
      const macro = await macroNamed(luis, "Escalated to engineering");
      const rendered = MacroRenderSchema.parse((await render(luis, id, macro.id)).body);
      expect(rendered.bodyText).toContain('("{{ workspace.name }} <b>bold</b>")');
      expect(rendered.bodyText).toContain("replying to {{agent.name}}.");
      expect(rendered.bodyText.endsWith("— Luis")).toBe(true);
    });

    it("says when the ticket cannot move to the macro's status right now", async () => {
      const id = await newTicket();
      const luis = await signIn("luis");
      await db
        .collection(Collections.tickets)
        .updateOne({ _id: new ObjectId(id) }, { $set: { status: "solved", solvedAt: new Date() } });
      const escalate = await macroNamed(luis, "Escalated to engineering");
      expect(MacroRenderSchema.parse((await render(luis, id, escalate.id)).body)).toMatchObject({
        statusAfter: "on_hold",
        statusAfterAllowed: false,
      });
      const resolved = await macroNamed(luis, "Resolved, closing the loop");
      expect(MacroRenderSchema.parse((await render(luis, id, resolved.id)).body).statusAfterAllowed).toBe(true);
    });

    it("refuses closed tickets, and other workspaces' tickets and macros", async () => {
      const id = await newTicket();
      const globexTicket = await newTicket(INBOX.globex);
      const ana = await signIn("ana");
      const macro = await macroNamed(ana, "Invoice download steps");

      // Ana is a Globex agent too, but her active workspace is Acme.
      const foreignTicket = await render(ana, globexTicket, macro.id);
      expect([foreignTicket.status, errorCode(foreignTicket.body)]).toEqual([404, "not_found"]);
      const tomas = await signIn("tomas", "globex-hosting");
      const foreignMacro = await render(tomas, globexTicket, macro.id);
      expect([foreignMacro.status, errorCode(foreignMacro.body)]).toEqual([404, "not_found"]);

      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(id) }, { $set: { status: "closed" } });
      const closed = await render(ana, id, macro.id);
      expect([closed.status, errorCode(closed.body)]).toEqual([409, "ticket_closed"]);

      const anonymous = await request(app.getHttpServer()).get(`/api/v1/tickets/${id}/macros/${macro.id}/render`);
      expect(anonymous.status).toBe(401);
    });
  });
});
