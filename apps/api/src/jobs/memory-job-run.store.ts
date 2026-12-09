import { ObjectId } from "mongodb";
import type { JobAttemptDoc, JobRunDoc } from "../database/documents";
import type { AttemptEnd, JobRunStore, NewJobRun } from "./job-run.store";

/** The parts of `JobRunStore` a job runner uses, kept in memory for unit tests. */
export class MemoryJobRunStore implements Pick<JobRunStore, "enqueue" | "get" | "discard" | "started" | "finished"> {
  readonly docs = new Map<string, JobRunDoc>();

  async enqueue(input: NewJobRun, now = new Date()): Promise<JobRunDoc> {
    const existing = this.docs.get(input.jobId);
    if (existing) return existing;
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
    this.docs.set(input.jobId, doc);
    return doc;
  }

  async get(tenantId: ObjectId, jobId: string): Promise<JobRunDoc | null> {
    const doc = this.docs.get(jobId);
    return doc && doc.tenantId.equals(tenantId) ? doc : null;
  }

  async discard(_tenantId: ObjectId, jobId: string): Promise<void> {
    this.docs.delete(jobId);
  }

  async started(_tenantId: ObjectId, jobId: string, attempt: number, now: Date): Promise<void> {
    const doc = this.docs.get(jobId);
    if (doc) Object.assign(doc, { state: "running", attempts: attempt, nextAttemptAt: null, updatedAt: now });
  }

  async finished(_tenantId: ObjectId, jobId: string, entry: JobAttemptDoc, end: AttemptEnd): Promise<void> {
    const doc = this.docs.get(jobId);
    if (!doc) return;
    doc.history.push(entry);
    doc.state = end.state;
    doc.updatedAt = entry.finishedAt;
    doc.nextAttemptAt = end.state === "retrying" ? end.nextAttemptAt : null;
    if (end.state === "completed") doc.completedAt = entry.finishedAt;
    else doc.lastError = { code: end.errorCode, attempt: entry.attempt, at: entry.finishedAt };
    if (end.state === "dead_letter") doc.deadLetteredAt = entry.finishedAt;
  }
}
