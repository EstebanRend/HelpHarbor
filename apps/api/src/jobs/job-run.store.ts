import { Inject, Injectable } from "@nestjs/common";
import { JOB_HISTORY_LIMIT, type JobListQuery, type JobRun } from "@helpharbor/contracts";
import { type Db, type Filter, MongoServerError, ObjectId } from "mongodb";
import { MONGO_DB } from "../database/database.module";
import { Collections, type JobAttemptDoc, type JobRunDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";

const DUPLICATE_KEY = 11000;

export function toJobRun(doc: JobRunDoc): JobRun {
  return {
    jobId: doc.jobId,
    kind: doc.kind,
    subject: { type: doc.subject.type, id: doc.subject.id.toHexString() },
    state: doc.state,
    attempts: doc.attempts,
    maxAttempts: doc.maxAttempts,
    manualRetries: doc.manualRetries,
    lastError: doc.lastError ? { code: doc.lastError.code, attempt: doc.lastError.attempt, at: doc.lastError.at.toISOString() } : null,
    nextAttemptAt: doc.nextAttemptAt?.toISOString() ?? null,
    history: doc.history.map((entry) => ({
      attempt: entry.attempt,
      startedAt: entry.startedAt.toISOString(),
      finishedAt: entry.finishedAt.toISOString(),
      durationMs: Math.round(entry.durationMs),
      outcome: entry.outcome,
      errorCode: entry.errorCode,
    })),
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
    completedAt: doc.completedAt?.toISOString() ?? null,
    deadLetteredAt: doc.deadLetteredAt?.toISOString() ?? null,
  };
}

export type NewJobRun = Pick<JobRunDoc, "jobId" | "tenantId" | "kind" | "subject" | "resourceId" | "maxAttempts" | "requestId">;

/** How an attempt ended, as recorded on the job. */
export type AttemptEnd =
  | { state: "completed" }
  | { state: "retrying"; errorCode: string; nextAttemptAt: Date }
  | { state: "dead_letter"; errorCode: string };

/** Job progress per workspace (`job_runs`). Every write names the tenant, like other tenant data. */
@Injectable()
export class JobRunStore {
  private readonly runs: TenantScopedCollection<JobRunDoc>;

  constructor(@Inject(MONGO_DB) db: Db) {
    this.runs = new TenantScopedCollection(db.collection<JobRunDoc>(Collections.jobRuns));
  }

  /** Records a queued job; a second call with the same `jobId` returns the first record. */
  async enqueue(input: NewJobRun, now = new Date()): Promise<JobRunDoc> {
    const doc: JobRunDoc = {
      _id: new ObjectId(),
      ...input,
      state: "queued",
      attempts: 0,
      manualRetries: 0,
      lastError: null,
      nextAttemptAt: null,
      history: [],
      createdAt: now,
      updatedAt: now,
      completedAt: null,
      deadLetteredAt: null,
    };
    try {
      await this.runs.insertOne(doc);
      return doc;
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY)) throw error;
      const existing = await this.runs.findOne({ tenantId: input.tenantId, jobId: input.jobId });
      if (!existing) throw error;
      return existing;
    }
  }

  get(tenantId: ObjectId, jobId: string): Promise<JobRunDoc | null> {
    return this.runs.findOne({ tenantId, jobId });
  }

  /** Removes a job that never reached the queue (Redis refused it). */
  async discard(tenantId: ObjectId, jobId: string): Promise<void> {
    await this.runs.deleteOne({ tenantId, jobId, state: "queued", attempts: 0 });
  }

  async started(tenantId: ObjectId, jobId: string, attempt: number, now: Date): Promise<void> {
    await this.runs.updateOne(
      { tenantId, jobId },
      { $set: { state: "running", attempts: attempt, nextAttemptAt: null, updatedAt: now } },
    );
  }

  async finished(tenantId: ObjectId, jobId: string, entry: JobAttemptDoc, end: AttemptEnd): Promise<void> {
    const at = entry.finishedAt;
    const set: Partial<JobRunDoc> = { state: end.state, updatedAt: at, nextAttemptAt: null };
    if (end.state === "completed") set.completedAt = at;
    else set.lastError = { code: end.errorCode, attempt: entry.attempt, at };
    if (end.state === "retrying") set.nextAttemptAt = end.nextAttemptAt;
    if (end.state === "dead_letter") set.deadLetteredAt = at;
    await this.runs.updateOne(
      { tenantId, jobId },
      { $set: set, $push: { history: { $each: [entry], $slice: -JOB_HISTORY_LIMIT } } },
    );
  }

  /**
   * Moves a dead-lettered job back to `queued` with a fresh set of attempts.
   * Only one caller wins; the others get null.
   */
  claimForRetry(tenantId: ObjectId, jobId: string, maxAttempts: number, now = new Date()): Promise<JobRunDoc | null> {
    return this.runs.findOneAndUpdate(
      { tenantId, jobId, state: "dead_letter" },
      {
        $set: { state: "queued", attempts: 0, maxAttempts, nextAttemptAt: null, completedAt: null, deadLetteredAt: null, updatedAt: now },
        $inc: { manualRetries: 1 },
      },
      { returnDocument: "after" },
    );
  }

  /** Puts a claimed job back into the dead-letter list when its retry could not be started. */
  async restoreDeadLetter(before: JobRunDoc): Promise<void> {
    await this.runs.updateOne(
      { tenantId: before.tenantId, jobId: before.jobId, state: "queued" },
      {
        $set: {
          state: "dead_letter",
          attempts: before.attempts,
          maxAttempts: before.maxAttempts,
          manualRetries: before.manualRetries,
          deadLetteredAt: before.deadLetteredAt,
          updatedAt: before.updatedAt,
        },
      },
    );
  }

  /** Newest first; `nextCursor` is the last job's id when there may be more. */
  async list(tenantId: ObjectId, query: JobListQuery): Promise<{ docs: JobRunDoc[]; nextCursor: string | null }> {
    const filter: Filter<JobRunDoc> = { tenantId };
    if (query.state) filter.state = query.state;
    if (query.kind) filter.kind = query.kind;
    if (query.cursor) filter._id = { $lt: new ObjectId(query.cursor) };
    const docs = await this.runs.find(filter, { sort: { _id: -1 }, limit: query.limit + 1 }).toArray();
    const page = docs.slice(0, query.limit);
    return { docs: page, nextCursor: docs.length > query.limit ? page[page.length - 1]!._id.toHexString() : null };
  }
}
