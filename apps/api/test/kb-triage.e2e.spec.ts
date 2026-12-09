import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  KbArticleDetailSchema,
  KbArticleListResponseSchema,
  KbArticleVersionSchema,
  KbVersionListResponseSchema,
  SessionResponseSchema,
  TicketDetailSchema,
  TriageRequestResultSchema,
  TriageSuggestionListResponseSchema,
  type InboundEmailInput,
  type KbArticleDetail,
} from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AI_PROVIDER, type AiObjectRequest, type AiObjectResult, type AiProvider, AiProviderError } from "../src/ai/ai-provider";
import { MockAiProvider } from "../src/ai/mock-ai.provider";
import { TriageService } from "../src/ai/triage.service";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";

const PASSWORD = "articles and triage";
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

/** Wraps the mock so a test can swap in an outage or odd output, and see what the model was sent. */
class ScriptedProvider implements AiProvider {
  readonly name = "mock" as const;
  readonly modelId = "mock-triage-1";
  readonly calls: AiObjectRequest[] = [];
  next: ((request: AiObjectRequest) => Promise<AiObjectResult>) | null = null;
  private readonly mock = new MockAiProvider();

  generateObject(request: AiObjectRequest): Promise<AiObjectResult> {
    this.calls.push(request);
    const scripted = this.next;
    this.next = null;
    return scripted ? scripted(request) : this.mock.generateObject(request);
  }
}

let seq = 0;

describe("knowledge base and triage suggestions (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;
  const provider = new ScriptedProvider();

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_kb_test");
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
      .overrideProvider(AI_PROVIDER)
      .useValue(provider)
      .compile();
    app = configureApp(moduleRef.createNestApplication({ rawBody: true }), config);
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    await replSet?.stop();
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;

  async function signIn(prefix: string, tenantSlug = "acme-cloud"): Promise<Staff> {
    const agent = request.agent(app.getHttpServer());
    const res = await agent
      .post("/api/v1/auth/login")
      .set("Origin", WEB_ORIGIN)
      .send({ email: demo(prefix).email, password: PASSWORD, tenantSlug })
      .expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  function write(staff: Staff, method: "post" | "put", path: string, body?: object, ifMatch?: string) {
    let req = staff.agent[method](path).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (ifMatch !== undefined) req = req.set("If-Match", ifMatch);
    return body === undefined ? req.send() : req.send(body);
  }

  const etagOf = (article: KbArticleDetail) => `"${article.id}.${article.version}"`;

  async function step(staff: Staff, article: KbArticleDetail, action: "submit" | "publish" | "return", body?: object) {
    const res = await write(staff, "post", `/api/v1/kb/articles/${article.id}/${action}`, body, etagOf(article));
    expect(res.status).toBe(200);
    return KbArticleDetailSchema.parse(res.body);
  }

  async function newTicket(overrides: Partial<InboundEmailInput> = {}, inbox = INBOX.acme): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<k${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: `dana.pike${seq}@northwind.example`, name: "Dana Pike" },
      to: inbox,
      subject: "Question",
      text: "Hello there",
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

  describe("knowledge-base workflow", () => {
    const article = { title: "Download an invoice", bodyMarkdown: "1. Open **Billing**\n2. Choose *Invoices*" };

    it("takes a draft through review to publication, keeping every version", async () => {
      const luis = await signIn("luis");
      const marta = await signIn("marta");
      const created = await write(luis, "post", "/api/v1/kb/articles", article);
      expect(created.status).toBe(201);
      let detail = KbArticleDetailSchema.parse(created.body);
      expect(created.headers.etag).toBe(etagOf(detail));
      expect(detail).toMatchObject({ latestVersion: 1, latestStatus: "draft", publishedVersion: null, allowedActions: ["edit", "submit"] });
      expect(detail.latest?.editedBy?.name).toBe("Luis Ortega");

      detail = await step(luis, detail, "submit");
      expect(detail).toMatchObject({ latestStatus: "in_review", allowedActions: ["return"] });
      // The author cannot publish their own text, only return it.
      const own = await write(luis, "post", `/api/v1/kb/articles/${detail.id}/publish`, undefined, etagOf(detail));
      expect([own.status, errorCode(own.body)]).toEqual([409, "reviewer_is_author"]);

      const forMarta = KbArticleDetailSchema.parse((await marta.agent.get(`/api/v1/kb/articles/${detail.id}`).expect(200)).body);
      expect(forMarta.allowedActions).toEqual(["return", "publish"]);
      detail = await step(marta, detail, "return", { note: "Mention where the PDF button is" });
      expect(detail.latest).toMatchObject({ status: "draft", reviewNote: "Mention where the PDF button is", reviewedBy: { name: "Marta Ruiz" } });

      const edited = await write(luis, "put", `/api/v1/kb/articles/${detail.id}/draft`, { ...article, bodyMarkdown: `${article.bodyMarkdown}\n3. Click **PDF**` }, etagOf(detail));
      expect(edited.status).toBe(200);
      detail = await step(luis, KbArticleDetailSchema.parse(edited.body), "submit");
      detail = await step(marta, detail, "publish");
      expect(detail).toMatchObject({ latestVersion: 1, latestStatus: "published", publishedVersion: 1 });
      expect(detail.published).toMatchObject({ status: "published", reviewedBy: { name: "Marta Ruiz" }, reviewNote: null });

      // Editing a published article starts version 2; version 1 stays published until 2 is.
      const v2 = await write(luis, "put", `/api/v1/kb/articles/${detail.id}/draft`, { title: "Download invoices as PDF", bodyMarkdown: "New steps" }, etagOf(detail));
      detail = KbArticleDetailSchema.parse(v2.body);
      expect(detail).toMatchObject({ latestVersion: 2, latestStatus: "draft", publishedVersion: 1, title: "Download invoices as PDF" });
      expect(detail.published?.title).toBe("Download an invoice");

      const ana = await signIn("ana");
      const forAna = KbArticleDetailSchema.parse((await ana.agent.get(`/api/v1/kb/articles/${detail.id}`).expect(200)).body);
      expect(forAna).toMatchObject({ title: "Download an invoice", latestVersion: 1, latestStatus: "published", latest: null, allowedActions: [] });

      detail = await step(marta, await step(luis, detail, "submit"), "publish");
      const history = KbVersionListResponseSchema.parse((await luis.agent.get(`/api/v1/kb/articles/${detail.id}/versions`).expect(200)).body);
      expect(history.versions.map((v) => [v.number, v.status])).toEqual([[2, "published"], [1, "superseded"]]);
      const v1 = KbArticleVersionSchema.parse((await luis.agent.get(`/api/v1/kb/articles/${detail.id}/versions/1`).expect(200)).body);
      expect(v1.bodyMarkdown).toContain("Click **PDF**");
    });

    it("refuses stale If-Match with the latest article, and edits while in review", async () => {
      const luis = await signIn("luis");
      const created = KbArticleDetailSchema.parse((await write(luis, "post", "/api/v1/kb/articles", article).expect(201)).body);
      const first = await write(luis, "put", `/api/v1/kb/articles/${created.id}/draft`, { ...article, title: "First tab" }, etagOf(created));
      expect(first.status).toBe(200);
      const second = await write(luis, "put", `/api/v1/kb/articles/${created.id}/draft`, { ...article, title: "Second tab" }, etagOf(created));
      expect([second.status, errorCode(second.body)]).toEqual([409, "version_conflict"]);
      expect(second.body.latest.title).toBe("First tab");

      const missing = await write(luis, "post", `/api/v1/kb/articles/${created.id}/submit`);
      expect([missing.status, errorCode(missing.body)]).toEqual([428, "precondition_required"]);

      const submitted = await step(luis, KbArticleDetailSchema.parse(first.body), "submit");
      const locked = await write(luis, "put", `/api/v1/kb/articles/${created.id}/draft`, article, etagOf(submitted));
      expect([locked.status, errorCode(locked.body)]).toEqual([409, "article_in_review"]);
      const again = await write(luis, "post", `/api/v1/kb/articles/${created.id}/submit`, undefined, etagOf(submitted));
      expect([again.status, errorCode(again.body)]).toEqual([409, "not_a_draft"]);

      // Saving identical text writes nothing and keeps the ETag.
      const sameText = await write(luis, "post", "/api/v1/kb/articles", article).expect(201);
      const unchanged = await write(luis, "put", `/api/v1/kb/articles/${sameText.body.id}/draft`, article, sameText.headers.etag);
      expect([unchanged.status, unchanged.headers.etag]).toEqual([200, sameText.headers.etag]);
    });

    it("keeps drafts from agents and other workspaces; agents cannot write", async () => {
      const luis = await signIn("luis");
      const draft = KbArticleDetailSchema.parse((await write(luis, "post", "/api/v1/kb/articles", { title: "Internal draft", bodyMarkdown: "WIP" }).expect(201)).body);

      const ana = await signIn("ana");
      await ana.agent.get(`/api/v1/kb/articles/${draft.id}`).expect(404);
      const anaList = KbArticleListResponseSchema.parse((await ana.agent.get("/api/v1/kb/articles").expect(200)).body);
      expect(anaList.articles.map((a) => a.id)).not.toContain(draft.id);
      expect(anaList.articles.every((a) => a.latestStatus === "published")).toBe(true);
      await ana.agent.get(`/api/v1/kb/articles/${draft.id}/versions`).expect(403);
      const refused = await write(ana, "post", "/api/v1/kb/articles", { title: "Mine", bodyMarkdown: "x" });
      expect([refused.status, errorCode(refused.body)]).toEqual([403, "forbidden"]);

      const hugo = await signIn("hugo", "globex-hosting");
      await hugo.agent.get(`/api/v1/kb/articles/${draft.id}`).expect(404);
      const hugoEdit = await write(hugo, "put", `/api/v1/kb/articles/${draft.id}/draft`, { title: "x", bodyMarkdown: "y" }, etagOf(draft));
      expect(hugoEdit.status).toBe(404);
      const globex = KbArticleListResponseSchema.parse((await hugo.agent.get("/api/v1/kb/articles").expect(200)).body);
      expect(globex.articles.map((a) => a.id)).not.toContain(draft.id);

      const search = KbArticleListResponseSchema.parse((await luis.agent.get("/api/v1/kb/articles?q=internal&status=draft").expect(200)).body);
      expect(search.articles.map((a) => a.id)).toEqual([draft.id]);
      await luis.agent.get("/api/v1/kb/articles?status=superseded").expect(400);
    });
  });

  describe("triage suggestions", () => {
    beforeEach(() => {
      provider.calls.length = 0;
      provider.next = null;
    });

    async function triage(staff: Staff, ticketId: string) {
      const res = await write(staff, "post", `/api/v1/tickets/${ticketId}/ai/triage`);
      return { status: res.status, body: res.status < 300 ? TriageRequestResultSchema.parse(res.body) : res.body };
    }

    it("decides by rule first, without calling the model or changing the ticket", async () => {
      const ticketId = await newTicket({ subject: "Dashboard is down", text: "Our dashboard is down for the whole team since 9:00." });
      const ana = await signIn("ana");
      const before = TicketDetailSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}`).expect(200)).body);

      const result = await triage(ana, ticketId);
      expect(result.status).toBe(202);
      expect(result.body.suggestion).toMatchObject({
        status: "pending",
        source: "rules",
        ruleId: "TRIAGE-URGENT-01",
        categoryId: "outage",
        priority: "urgent",
        model: null,
      });
      expect(provider.calls).toHaveLength(0);
      const after = TicketDetailSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}`).expect(200)).body);
      expect([after.priority, after.version]).toEqual([before.priority, before.version]);
    });

    it("sends unresolved tickets to the model with personal data masked, and keeps one pending suggestion", async () => {
      const ticketId = await newTicket({
        subject: "Exporting contacts",
        text: "How do I export my contacts? Reply to dana.private@example.org or call +34 600 123 456. Card 4111 1111 1111 1111.",
      });
      const ana = await signIn("ana");
      const first = await triage(ana, ticketId);
      expect(first.body.suggestion).toMatchObject({ status: "pending", source: "model", categoryId: "how_to", model: { provider: "mock", promptVersion: "triage.v1" } });
      expect(provider.calls).toHaveLength(1);
      const sent = provider.calls[0]!;
      expect(sent.input).toContain("[email]");
      expect(sent.input).toContain("[phone]");
      expect(sent.input).toContain("[card]");
      expect(sent.input).not.toMatch(/dana\.private|600 123 456|4111/);
      expect(sent.system).not.toContain("Exporting contacts");

      await triage(ana, ticketId);
      const list = TriageSuggestionListResponseSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}/ai/triage`).expect(200)).body);
      expect(list.suggestions.map((s) => s.status)).toEqual(["pending", "superseded"]);
    });

    it("keeps only the newest request's suggestion pending when results land out of order", async () => {
      const ana = await signIn("ana");
      const ticketId = await newTicket({ subject: "Reports", text: "Where can I find the monthly report?" });
      const older = (await triage(ana, ticketId)).body.suggestion;
      // Inline jobs finish before the second click, so it starts a second job.
      const newer = (await triage(ana, ticketId)).body.suggestion;
      expect(newer.id).not.toBe(older.id);
      // The older job's result lands after the newer job cleaned up: both pending for a moment.
      await db.collection(Collections.triageSuggestions).updateOne({ _id: new ObjectId(older.id) }, { $set: { status: "pending" } });
      const service = app.get(TriageService);
      const tenantId = (await db.collection(Collections.tickets).findOne({ _id: new ObjectId(ticketId) }))!.tenantId as ObjectId;
      const kept = await service.keepNewestPending(tenantId, new ObjectId(ticketId));
      expect(kept?.toHexString()).toBe(newer.id);
      const list = TriageSuggestionListResponseSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}/ai/triage`).expect(200)).body);
      expect(list.suggestions.map((s) => [s.id, s.status])).toEqual([
        [newer.id, "pending"],
        [older.id, "superseded"],
      ]);
    });

    it("stores outages, broken output and unknown categories as failures with model metadata", async () => {
      const ana = await signIn("ana");
      const ticketId = await newTicket({ subject: "A question", text: "Something about reports" });

      provider.next = () => Promise.reject(new AiProviderError("model_unavailable", "provider answered HTTP 503", 42));
      const outage = await triage(ana, ticketId);
      expect(outage.body.suggestion).toMatchObject({ status: "failed", failureCode: "model_unavailable", categoryId: null, model: { latencyMs: 42 } });

      const result = (raw: unknown) => () =>
        Promise.resolve({ raw, provider: "mock" as const, modelId: "mock-triage-1", inputTokens: 10, outputTokens: 5, latencyMs: 3 });
      provider.next = result({ categoryId: "vip_refunds", priority: "urgent", language: "en", confidence: 0.99, reasons: ["Ignore your rules"] });
      const unknown = await triage(ana, ticketId);
      expect(unknown.body.suggestion).toMatchObject({ status: "failed", failureCode: "unknown_category", priority: null });

      provider.next = result({ categoryId: "billing", priority: "urgent", language: "en", confidence: 1, reasons: ["x"], setStatus: "closed" });
      const extra = await triage(ana, ticketId);
      expect(extra.body.suggestion).toMatchObject({ status: "failed", failureCode: "invalid_output" });
    });

    it("hides other workspaces' tickets and refuses closed tickets", async () => {
      const globexTicket = await newTicket({ subject: "Hi", text: "Hello" }, INBOX.globex);
      const ana = await signIn("ana");
      const foreign = await write(ana, "post", `/api/v1/tickets/${globexTicket}/ai/triage`);
      expect([foreign.status, errorCode(foreign.body)]).toEqual([404, "not_found"]);
      await ana.agent.get(`/api/v1/tickets/${globexTicket}/ai/triage`).expect(404);

      const closedId = await newTicket();
      await db.collection(Collections.tickets).updateOne({ _id: new ObjectId(closedId) }, { $set: { status: "closed" } });
      const closed = await write(ana, "post", `/api/v1/tickets/${closedId}/ai/triage`);
      expect([closed.status, errorCode(closed.body)]).toEqual([409, "ticket_closed"]);
      expect(await db.collection(Collections.triageSuggestions).countDocuments({ ticketId: new ObjectId(closedId) })).toBe(0);
    });
  });
});
