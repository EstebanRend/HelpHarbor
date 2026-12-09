import { z } from "zod";
import { ObjectIdSchema } from "./common";

/** Background jobs whose progress is tracked per workspace. */
export const JOB_KINDS = ["ai.triage"] as const;
export const JobKindSchema = z.enum(JOB_KINDS);
export type JobKind = z.infer<typeof JobKindSchema>;

/**
 * `queued` → `running` → `completed`, or → `retrying` (waiting for the next
 * attempt after a backoff) → `running` …, or → `dead_letter` once attempts
 * run out or the error cannot be retried. A lead or admin can send a
 * dead-lettered job back to `queued`.
 */
export const JOB_STATES = ["queued", "running", "retrying", "completed", "dead_letter"] as const;
export const JobStateSchema = z.enum(JOB_STATES);
export type JobState = z.infer<typeof JobStateSchema>;

export const JOB_MAX_ATTEMPTS_LIMIT = 10;
/** Attempts kept in a job's history; older ones are dropped. */
export const JOB_HISTORY_LIMIT = 20;

/** Error codes only: job records and logs never carry messages, which could quote ticket text. */
const ErrorCodeSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const JobAttemptSchema = z.object({
  attempt: z.number().int().positive(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  durationMs: z.number().int().min(0),
  outcome: z.enum(["completed", "failed"]),
  errorCode: ErrorCodeSchema.nullable(),
});
export type JobAttempt = z.infer<typeof JobAttemptSchema>;

export const JobRunSchema = z.object({
  jobId: z.string().min(1),
  kind: JobKindSchema,
  /** What the job works on, e.g. the ticket a triage suggestion is for. */
  subject: z.object({ type: z.literal("ticket"), id: ObjectIdSchema }),
  state: JobStateSchema,
  /** Attempts started since the job was (re)queued. */
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().positive().max(JOB_MAX_ATTEMPTS_LIMIT),
  /** Times a lead or admin sent the job back from the dead-letter list. */
  manualRetries: z.number().int().min(0),
  lastError: z.object({ code: ErrorCodeSchema, attempt: z.number().int().positive(), at: z.iso.datetime() }).nullable(),
  /** When the next attempt is due while `retrying`; null otherwise. */
  nextAttemptAt: z.iso.datetime().nullable(),
  history: z.array(JobAttemptSchema).max(JOB_HISTORY_LIMIT),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  completedAt: z.iso.datetime().nullable(),
  deadLetteredAt: z.iso.datetime().nullable(),
});
export type JobRun = z.infer<typeof JobRunSchema>;

export const JOB_LIST_LIMIT_MAX = 100;

/** Query of `GET /api/v1/jobs`; newest job first, `cursor` = `nextCursor` of the previous page. */
export const JobListQuerySchema = z.strictObject({
  state: JobStateSchema.optional(),
  kind: JobKindSchema.optional(),
  cursor: z.string().regex(/^[a-f0-9]{24}$/, "must be a cursor returned by this endpoint").optional(),
  limit: z.coerce.number().int().min(1).max(JOB_LIST_LIMIT_MAX).default(25),
});
export type JobListQuery = z.infer<typeof JobListQuerySchema>;

export const JobListResponseSchema = z.object({
  jobs: z.array(JobRunSchema),
  nextCursor: z.string().nullable(),
});
export type JobListResponse = z.infer<typeof JobListResponseSchema>;
