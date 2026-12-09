import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import {
  CSRF_HEADER_NAME,
  ErrorEnvelopeSchema,
  INBOUND_SIGNATURE_HEADER,
  InboundEmailResultSchema,
  JobListResponseSchema,
  JobRunSchema,
  SessionResponseSchema,
  TicketDetailSchema,
  TriageRequestResultSchema,
  TriageSuggestionListResponseSchema,
  type JobRun,
} from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import type TestAgent from "supertest/lib/agent";
import { AI_PROVIDER, type AiObjectRequest, type AiObjectResult, type AiProvider, AiProviderError } from "../src/ai/ai-provider";
import { MockAiProvider } from "../src/ai/mock-ai.provider";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import { Collections, type JobRunDoc, type TriageSuggestionDoc } from "../src/database/documents";
import { ensureCollections } from "../src/database/schema";
import { signInboundRequest } from "../src/inbound/signature";
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { seedDemoSla } from "../src/seed/demo-sla";

const PASSWORD = "jobs retry then rest";
const SECRET = "test-inbound-secret-0123456789abcdef";
const WEB_ORIGIN = "http://localhost:3000";
const INBOX = "acme-cloud@inbound.helpharbor.example";

/** Answers from a script, one entry per call, then like the mock. */
class QueuedProvider implements AiProvider {
  readonly name = "mock" as const;
  readonly modelId = "mock-triage-1";
  calls = 0;
  script: (() => Promise<AiObjectResult>)[] = [];
  private readonly mock = new MockAiProvider();

  generateObject(req: AiObjectRequest): Promise<AiObjectResult> {
    this.calls += 1;
    const next = this.script.shift();
    return next ? next() : this.mock.generateObject(req);
  }
}

const timeout = () => Promise.reject(new AiProviderError("timeout", "no answer within 10000 ms", 10_000));
/** Not a provider error: a bug or a broken dependency, which the job retries and then dead-letters. */
const crash = () => Promise.reject(new Error("socket hang up while reading the customer's message"));

interface Staff {
  agent: TestAgent;
  csrf: string;
}

describe("background job retries, dead letters and the job status API (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let db: Db;
  let app: INestApplication;
  const provider = new QueuedProvider();
  let seq = 0;

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    const uri = replSet.getUri("helpharbor_jobs_test");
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
      JOB_MAX_ATTEMPTS: "3",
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

  beforeEach(() => {
    provider.calls = 0;
    provider.script = [];
  });

  const errorCode = (body: unknown) => ErrorEnvelopeSchema.parse(body).error.code;

  async function signIn(prefix: string, tenantSlug = "acme-cloud"): Promise<Staff> {
    const user = DEMO_USERS.find((u) => u.email.startsWith(`${prefix}.`));
    if (!user) throw new Error(`no demo user ${prefix}`);
    const agent = request.agent(app.getHttpServer());
    const res = await agent.post("/api/v1/auth/login").set("Origin", WEB_ORIGIN).send({ email: user.email, password: PASSWORD, tenantSlug }).expect(200);
    return { agent, csrf: SessionResponseSchema.parse(res.body).csrfToken };
  }

  const post = (staff: Staff, path: string) => staff.agent.post(path).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf).send();

  async function newTicket(): Promise<string> {
    seq += 1;
    const raw = JSON.stringify({
      messageId: `<j${seq}.${Date.now()}@mail.northwind.example>`,
      from: { email: `dana.pike${seq}@northwind.example`, name: "Dana Pike" },
      to: INBOX,
      subject: "Question about reports",
      text: "Where do I find the weekly report settings?",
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

  async function triage(staff: Staff, ticketId: string, requestId?: string) {
    let req = staff.agent.post(`/api/v1/tickets/${ticketId}/ai/triage`).set("Origin", WEB_ORIGIN).set(CSRF_HEADER_NAME, staff.csrf);
    if (requestId) req = req.set("x-request-id", requestId);
    const res = await req.send().expect(202);
    return TriageRequestResultSchema.parse(res.body);
  }

  async function job(staff: Staff, jobId: string): Promise<JobRun> {
    const res = await staff.agent.get(`/api/v1/jobs/${jobId}`).expect(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    return JobRunSchema.parse(res.body);
  }

  const attempts = (run: JobRun) => run.history.map((h) => [h.attempt, h.outcome, h.errorCode]);

  async function deadLettered(staff: Staff): Promise<{ ticketId: string; jobId: string }> {
    const ticketId = await newTicket();
    provider.script = [crash, crash, crash];
    const { jobId, suggestion } = await triage(staff, ticketId);
    expect(suggestion).toMatchObject({ status: "failed", failureCode: "job_failed" });
    return { ticketId, jobId };
  }

  it("retries a timing-out model and keeps every attempt on the job, linked to the request", async () => {
    const ana = await signIn("ana");
    const ticketId = await newTicket();
    provider.script = [timeout, timeout];
    const { jobId, suggestion } = await triage(ana, ticketId, "req-retry-0001");
    expect(provider.calls).toBe(3);
    expect(suggestion).toMatchObject({ status: "pending", source: "model", failureCode: null });

    const run = await job(ana, jobId);
    expect(run).toMatchObject({
      jobId,
      kind: "ai.triage",
      subject: { type: "ticket", id: ticketId },
      state: "completed",
      attempts: 3,
      maxAttempts: 3,
      manualRetries: 0,
      lastError: { code: "timeout", attempt: 2 },
      nextAttemptAt: null,
      deadLetteredAt: null,
    });
    expect(attempts(run)).toEqual([
      [1, "failed", "timeout"],
      [2, "failed", "timeout"],
      [3, "completed", null],
    ]);
    const stored = await db.collection<JobRunDoc>(Collections.jobRuns).findOne({ jobId });
    expect(stored?.requestId).toBe("req-retry-0001");
  });

  it("falls back to manual triage when the model keeps failing, without dead-lettering", async () => {
    const ana = await signIn("ana");
    const ticketId = await newTicket();
    provider.script = [timeout, timeout, timeout];
    const { jobId, suggestion } = await triage(ana, ticketId);
    expect(suggestion).toMatchObject({ status: "failed", failureCode: "timeout" });
    const run = await job(ana, jobId);
    expect(run.state).toBe("completed");
    expect(attempts(run)).toEqual([
      [1, "failed", "timeout"],
      [2, "failed", "timeout"],
      [3, "completed", null],
    ]);
  });

  it("dead-letters a job that keeps breaking, fails its suggestion and leaves the ticket free for a new request", async () => {
    const ana = await signIn("ana");
    const { ticketId, jobId } = await deadLettered(ana);
    const run = await job(ana, jobId);
    expect(run).toMatchObject({ state: "dead_letter", attempts: 3, lastError: { code: "internal_error", attempt: 3 } });
    expect(run.deadLetteredAt).not.toBeNull();
    // Codes only: the error message quoted the customer's message.
    expect(JSON.stringify(run)).not.toMatch(/socket hang up|customer/);
    const ticket = TicketDetailSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}`).expect(200)).body);
    expect(ticket.version).toBe(1);
    expect((await triage(ana, ticketId)).suggestion.status).toBe("pending");
  });

  it("shows a job to every staff member of its workspace only", async () => {
    const ana = await signIn("ana");
    const { jobId } = await deadLettered(ana);
    await job(ana, jobId);
    const grace = await signIn("grace", "globex-hosting");
    expect(errorCode((await grace.agent.get(`/api/v1/jobs/${jobId}`).expect(404)).body)).toBe("not_found");
    const globexList = JobListResponseSchema.parse((await grace.agent.get("/api/v1/jobs").expect(200)).body);
    expect(globexList.jobs.map((j) => j.jobId)).not.toContain(jobId);
    await ana.agent.get("/api/v1/jobs/NOT-A-JOB").expect(404);
    await request(app.getHttpServer()).get(`/api/v1/jobs/${jobId}`).expect(401);
  });

  it("lists the dead-letter queue for leads and admins, newest first, page by page", async () => {
    const ana = await signIn("ana");
    const first = await deadLettered(ana);
    const second = await deadLettered(ana);
    expect(errorCode((await ana.agent.get("/api/v1/jobs?state=dead_letter").expect(403)).body)).toBe("forbidden");

    const luis = await signIn("luis");
    const page1 = JobListResponseSchema.parse((await luis.agent.get("/api/v1/jobs?state=dead_letter&limit=1").expect(200)).body);
    expect(page1.jobs.map((j) => j.jobId)).toEqual([second.jobId]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = JobListResponseSchema.parse(
      (await luis.agent.get(`/api/v1/jobs?state=dead_letter&limit=1&cursor=${page1.nextCursor}`).expect(200)).body,
    );
    expect(page2.jobs.map((j) => j.jobId)).toEqual([first.jobId]);
    const all = JobListResponseSchema.parse((await luis.agent.get("/api/v1/jobs?state=dead_letter&limit=100").expect(200)).body);
    expect(all.jobs.every((j) => j.state === "dead_letter")).toBe(true);
    const completed = JobListResponseSchema.parse((await luis.agent.get("/api/v1/jobs?state=completed&kind=ai.triage").expect(200)).body);
    expect(completed.jobs.every((j) => j.state === "completed")).toBe(true);

    expect(errorCode((await luis.agent.get("/api/v1/jobs?state=lost").expect(400)).body)).toBe("validation_failed");
    expect(errorCode((await luis.agent.get("/api/v1/jobs?cursor=abc").expect(400)).body)).toBe("validation_failed");
    expect(errorCode((await luis.agent.get("/api/v1/jobs?limit=500").expect(400)).body)).toBe("validation_failed");
  });

  it("lets a lead send a dead-lettered job back once, which reruns it with fresh attempts", async () => {
    const ana = await signIn("ana");
    const { ticketId, jobId } = await deadLettered(ana);
    expect(errorCode((await post(ana, `/api/v1/jobs/${jobId}/retry`).expect(403)).body)).toBe("forbidden");

    const luis = await signIn("luis");
    provider.script = [timeout];
    const res = await post(luis, `/api/v1/jobs/${jobId}/retry`).expect(202);
    const retried = JobRunSchema.parse(res.body);
    expect(retried).toMatchObject({ state: "completed", attempts: 2, manualRetries: 1, deadLetteredAt: null });
    expect(attempts(retried)).toEqual([
      [1, "failed", "internal_error"],
      [2, "failed", "internal_error"],
      [3, "failed", "internal_error"],
      [1, "failed", "timeout"],
      [2, "completed", null],
    ]);
    const list = TriageSuggestionListResponseSchema.parse((await ana.agent.get(`/api/v1/tickets/${ticketId}/ai/triage`).expect(200)).body);
    expect(list.suggestions.find((s) => s.jobId === jobId)).toMatchObject({ status: "pending", failureCode: null });

    const again = await post(luis, `/api/v1/jobs/${jobId}/retry`).expect(409);
    expect(errorCode(again.body)).toBe("job_not_dead_lettered");
    expect(again.body.job).toMatchObject({ jobId, state: "completed" });
  });

  it("refuses a retry while the ticket already has triage queued, and keeps the job dead-lettered", async () => {
    const ana = await signIn("ana");
    const { ticketId, jobId } = await deadLettered(ana);
    const suggestions = db.collection<TriageSuggestionDoc>(Collections.triageSuggestions);
    const failed = await suggestions.findOne({ jobId });
    const _id = new ObjectId();
    await suggestions.insertOne({ ...failed!, _id, jobId: `triage-${_id.toHexString()}`, status: "queued", failureCode: null, completedAt: null });

    const marta = await signIn("marta");
    const res = await post(marta, `/api/v1/jobs/${jobId}/retry`).expect(409);
    expect(errorCode(res.body)).toBe("already_queued");
    expect(await job(ana, jobId)).toMatchObject({ state: "dead_letter", manualRetries: 0 });
    expect(await suggestions.findOne({ jobId })).toMatchObject({ status: "failed", failureCode: "job_failed", ticketId: new ObjectId(ticketId) });
  });
});
