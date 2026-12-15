import type {
  AiProviderName,
  BusinessWindow,
  JobKind,
  JobState,
  KbVersionStatus,
  MacroVariable,
  SlaTargetName,
  SlaWeekday,
  MessageAuthorType,
  ThreadMatch,
  MessageKind,
  Role,
  TicketEventType,
  TicketPriority,
  TicketStatus,
  TriageCategory,
  DraftFailureCode,
  ReplyDraftStatus,
  TriageFailureCode,
  TriageSuggestionStatus,
} from "@helpharbor/contracts";
import type { ObjectId } from "mongodb";

/** Collection names in one place so scripts, tests and repositories agree. */
export const Collections = {
  tenants: "tenants",
  users: "users",
  memberships: "memberships",
  sessions: "sessions",
  counters: "counters",
  customers: "customers",
  tickets: "tickets",
  messages: "messages",
  ticketEvents: "ticket_events",
  outboxEvents: "outbox_events",
  macros: "macros",
  slaCalendars: "sla_calendars",
  slaPolicies: "sla_policies",
  slaBreaches: "sla_breaches",
  kbArticles: "kb_articles",
  kbArticleVersions: "kb_article_versions",
  kbChunks: "kb_chunks",
  triageSuggestions: "triage_suggestions",
  replyDrafts: "reply_drafts",
  jobRuns: "job_runs",
  reportRollups: "report_daily_rollups",
} as const;

export interface TenantDoc {
  _id: ObjectId;
  slug: string;
  name: string;
  /** IANA time zone used by the business calendar, e.g. `Europe/Madrid`. */
  timezone: string;
  createdAt: Date;
}

export interface UserDoc {
  _id: ObjectId;
  /** Trimmed, lower-cased email; unique across the platform. */
  emailNormalized: string;
  displayName: string;
  /** argon2id PHC string. */
  passwordHash: string;
  disabledAt: Date | null;
  createdAt: Date;
}

/** Links a user to a tenant with one role. Every tenant-owned document carries `tenantId`. */
export interface MembershipDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  userId: ObjectId;
  role: Role;
  createdAt: Date;
}

export interface SessionDoc {
  _id: ObjectId;
  /** SHA-256 of the cookie value; the raw token is never stored. */
  tokenHash: string;
  userId: ObjectId;
  activeTenantId: ObjectId | null;
  csrfToken: string;
  createdAt: Date;
  lastSeenAt: Date;
  /** Hard limit from login time. */
  absoluteExpiresAt: Date;
  /** min(lastSeenAt + idle timeout, absoluteExpiresAt); a TTL index removes the document after it. */
  expiresAt: Date;
}

/** Per-tenant sequences, e.g. `{ tenantId, name: "ticket", seq: 42 }`. Incremented inside transactions, so numbers have no gaps. */
export interface CounterDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  name: "ticket";
  seq: number;
}

export interface CustomerDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  /** Trimmed, lower-cased; unique per tenant. */
  emailNormalized: string;
  displayName: string;
  createdAt: Date;
}

export interface TicketDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  number: number;
  subject: string;
  status: TicketStatus;
  priority: TicketPriority;
  channel: "email";
  customerId: ObjectId;
  assigneeId: ObjectId | null;
  /** Random token in the reply address (`<slug>+<token>@…`); threads replies even without mail headers. */
  replyToken: string;
  followUpOfTicketId: ObjectId | null;
  messageCount: number;
  /** First public agent reply. Absent on tickets stored before replies existed. */
  firstRespondedAt?: Date | null;
  /** Last move to `solved`; the reopen window counts from it. Absent on older tickets. */
  solvedAt?: Date | null;
  /** SLA terms copied when the ticket was received; absent/null when the workspace had no calendar or policy then. */
  sla?: TicketSlaDoc | null;
  /**
   * Earliest due time of a running SLA target not yet recorded as breached;
   * null when nothing can breach until the clock changes. The breach-check job
   * looks for tickets whose time has come.
   */
  slaNextCheckAt?: Date | null;
  /** Incremented on every change; the `ETag` and `If-Match` checks use it. */
  version: number;
  createdAt: Date;
  updatedAt: Date;
  /** Latest `occurredAt` of any message; the queue is sorted by it. */
  lastActivityAt: Date;
}

/** Messages are immutable once stored; the repository has no update path for them. */
export interface MessageDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  kind: MessageKind;
  direction: "inbound" | "outbound";
  authorType: MessageAuthorType;
  authorCustomerId: ObjectId | null;
  authorUserId: ObjectId | null;
  authorName: string;
  subject: string;
  bodyText: string;
  bodyHtml: string | null;
  /** RFC 5322 Message-ID of inbound mail; unique per tenant when present. */
  externalMessageId: string | null;
  /** `In-Reply-To` and `References` of inbound mail, used to thread later or earlier messages. */
  threadRefs: string[];
  /** SHA-256 of the normalized inbound payload; tells a redelivery from a reused Message-ID. */
  contentHash: string | null;
  /** How an inbound message found its ticket; null for messages written in HelpHarbor. */
  threadMatch: ThreadMatch | null;
  /** `Idempotency-Key` of the agent command that wrote it; unique per tenant and author. */
  idempotencyKey?: string | null;
  /** SHA-256 of the command (ticket, kind, text, status); tells a retry from a reused key. */
  requestHash?: string | null;
  occurredAt: Date;
  receivedAt: Date;
}

export type { TicketEventType };

export type EventActor =
  | { type: "customer"; id: ObjectId }
  | { type: "user"; id: ObjectId }
  | { type: "system" };

/** Append-only history of a ticket; the source for timelines, reports and SLA recomputation. */
export interface TicketEventDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  type: TicketEventType;
  actor: EventActor;
  at: Date;
  payload: Record<string, unknown>;
}

export type OutboxEventType = "ticket.created" | "ticket.updated" | "message.created" | "sla.breached";

/**
 * Written in the same transaction as the change; `OutboxRelay` publishes it to
 * the workspace's sockets after commit and then sets `publishedAt`.
 */
export interface OutboxEventDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  type: OutboxEventType;
  aggregateId: ObjectId;
  payload: Record<string, unknown>;
  createdAt: Date;
  publishedAt: Date | null;
  /** Relay instance currently publishing the event; another may take over once `claimedUntil` passed. */
  claimedBy?: string;
  claimedUntil?: Date;
}

/** Shared reply template of one workspace; rendered on the server for a ticket, never sent by itself. */
export interface MacroDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  name: string;
  /** `macroNameKey(name)`; unique per tenant. */
  nameKey: string;
  bodyText: string;
  kind: MessageKind;
  statusAfter: TicketStatus | null;
  /** Variables the body uses, from `parseMacroTemplate`. */
  variables: MacroVariable[];
  /** Incremented on every edit; the `ETag` and `If-Match` checks use it. */
  version: number;
  createdBy: ObjectId | null;
  updatedBy: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

/** One SLA clock as stored; `since` is the instant of the last change (running since / paused at / stopped at). */
export interface SlaClockDoc {
  state: "running" | "paused" | "stopped";
  consumedMs: number;
  since: Date;
}

export interface SlaTargetDoc {
  targetMins: number;
  clock: SlaClockDoc;
  /** When a running clock reaches the target; null otherwise. */
  dueAt: Date | null;
  /**
   * When the target was missed, once recorded (by a ticket command or the
   * breach-check job, together with an `sla_breaches` row). Internal
   * bookkeeping: never cleared, not part of the API representation.
   */
  breachedAt: Date | null;
}

/** Policy and calendar versions in force for a ticket, the due times first given, and the live clocks. */
export interface TicketSlaDoc {
  priority: TicketPriority;
  policyVersion: number;
  calendarVersion: number;
  firstResponseMins: number;
  resolutionMins: number;
  startedAt: Date;
  firstResponseDueAt: Date;
  resolutionDueAt: Date;
  /** Absent on tickets stored before clocks existed; read with `slaTargetsOf`. */
  firstResponse?: SlaTargetDoc;
  resolution?: SlaTargetDoc;
}

/**
 * One missed SLA target of one ticket. The unique index on
 * (tenantId, ticketId, target) makes recording a breach happen exactly once,
 * however many checks or commands notice it.
 */
export interface SlaBreachDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  target: SlaTargetName;
  priority: TicketPriority;
  policyVersion: number;
  calendarVersion: number;
  targetMins: number;
  /** The instant the target was reached without being met. */
  breachedAt: Date;
  /** When the breach was recorded, and by what. */
  detectedAt: Date;
  detectedBy: "job" | "command";
}

/**
 * One version of a workspace's business calendar. Versions are append-only
 * (no update path); the highest `version` is current.
 */
export interface SlaCalendarDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  version: number;
  timeZone: string;
  weekly: Record<SlaWeekday, BusinessWindow[]>;
  /** Local dates `YYYY-MM-DD`, sorted. */
  holidays: string[];
  createdBy: ObjectId | null;
  createdAt: Date;
}

/** One version of the SLA targets for one priority; append-only like calendars. */
export interface SlaPolicyDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  priority: TicketPriority;
  version: number;
  firstResponseMins: number;
  resolutionMins: number;
  createdBy: ObjectId | null;
  createdAt: Date;
}

/**
 * Head of one knowledge-base article: which version is newest and which is
 * published. Versions live in `kb_article_versions`; both are written in one
 * transaction, and every change bumps `version` (the `ETag`).
 */
export interface KbArticleDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  /** Title of the newest version. */
  title: string;
  latestVersion: number;
  latestStatus: KbVersionStatus;
  publishedVersion: number | null;
  /** Title of the published version, shown to people who only see published articles. */
  publishedTitle: string | null;
  version: number;
  createdBy: ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * One numbered version of an article. Only a `draft` changes in place; once
 * submitted its text is fixed, and a published version only ever moves on to
 * `superseded`.
 */
export interface KbArticleVersionDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  articleId: ObjectId;
  number: number;
  status: KbVersionStatus;
  title: string;
  bodyMarkdown: string;
  createdBy: ObjectId | null;
  createdAt: Date;
  editedBy: ObjectId | null;
  editedAt: Date;
  submittedAt: Date | null;
  reviewNote: string | null;
  reviewedBy: ObjectId | null;
  publishedAt: Date | null;
}

/** Model metadata kept with a suggestion the AI provider produced (or failed to). */
export interface TriageModelRunDoc {
  provider: AiProviderName;
  modelId: string;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  latencyMs: number;
}

export interface TriageDecisionDoc {
  decision: "accept" | "reject";
  decidedBy: ObjectId;
  decidedAt: Date;
  reason: string | null;
  appliedPriority: boolean;
}

/**
 * A triage suggestion for one ticket. Stored apart from the ticket and never
 * applied by the job: an agent accepts or rejects it. At most one is `queued`
 * per ticket (partial unique index).
 */
export interface TriageSuggestionDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  /** Ticket version the job read; shown so a reviewer knows the ticket may have moved on. */
  ticketVersion: number | null;
  jobId: string;
  status: TriageSuggestionStatus;
  source: "rules" | "model" | null;
  ruleId: string | null;
  categoryId: TriageCategory | null;
  priority: TicketPriority | null;
  language: string | null;
  confidence: number | null;
  reasons: string[];
  failureCode: TriageFailureCode | null;
  model: TriageModelRunDoc | null;
  /** Set once when an agent accepts or rejects a pending suggestion. Absent on suggestions stored before decisions existed. */
  decision?: TriageDecisionDoc | null;
  requestedBy: ObjectId;
  requestedAt: Date;
  completedAt: Date | null;
}

export interface JobAttemptDoc {
  attempt: number;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
  outcome: "completed" | "failed";
  errorCode: string | null;
}

/**
 * Progress of one background job in a workspace, written by the worker that
 * runs it (or the request, with inline jobs). `jobId` is the BullMQ job ID.
 * Jobs in `dead_letter` form the dead-letter list.
 */
export interface JobRunDoc {
  _id: ObjectId;
  jobId: string;
  tenantId: ObjectId;
  kind: JobKind;
  subject: { type: "ticket"; id: ObjectId };
  /** The record the job completes, e.g. the triage suggestion. */
  resourceId: ObjectId;
  state: JobState;
  attempts: number;
  maxAttempts: number;
  manualRetries: number;
  lastError: { code: string; attempt: number; at: Date } | null;
  nextAttemptAt: Date | null;
  history: JobAttemptDoc[];
  /** Request that queued the job, so its logs can be followed into the worker. */
  requestId: string | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
  deadLetteredAt: Date | null;
}

/**
 * One chunk of a published knowledge-base version. Chunks of an article are
 * replaced in the transaction that publishes a new version, so only the
 * published text is ever retrievable. `embedding` is filled afterwards by the
 * embedder and is null (or from an older `embeddingModel`) until then.
 */
export interface KbChunkDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  articleId: ObjectId;
  articleVersion: number;
  status: "published";
  index: number;
  title: string;
  heading: string;
  text: string;
  /** Search terms of title, heading and text (`searchTerms`), for text retrieval. */
  terms: string[];
  /** SHA-256 of heading and text; an embedding is only stored for the text it was computed from. */
  textHash: string;
  embeddingModel: string | null;
  embedding: number[] | null;
  embeddedAt: Date | null;
  createdAt: Date;
}

export interface DraftCitationDoc {
  marker: number;
  articleId: ObjectId;
  articleVersion: number;
  chunkId: ObjectId;
  heading: string;
  excerpt: string;
}

/**
 * A reply draft for one ticket. `no_coverage` drafts have no body and keep
 * the query terms that found nothing, for the KB gap report.
 */
export interface ReplyDraftDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  ticketId: ObjectId;
  ticketVersion: number;
  status: ReplyDraftStatus;
  body: string | null;
  citations: DraftCitationDoc[];
  uncitedSentences: string[];
  unsupportedQuestions: string[];
  failureCode: DraftFailureCode | null;
  retrieval: {
    mode: "local" | "atlas";
    embeddingModel: string | null;
    queryTerms: string[];
    candidates: { chunkId: ObjectId; score: number }[];
  };
  model: TriageModelRunDoc | null;
  requestedBy: ObjectId;
  createdAt: Date;
}

/**
 * SLA metrics of one complete local day of a workspace, stored by the rollup
 * job from the ticket event log (`reports/sla-metrics.ts`). A rollup is only
 * used while its `timeZone` and `metricsVersion` are still the workspace's;
 * the job rewrites recent days whose digest no longer matches the log.
 */
export interface ReportRollupDoc {
  _id: ObjectId;
  tenantId: ObjectId;
  /** Local date `YYYY-MM-DD`; unique per tenant. */
  date: string;
  timeZone: string;
  metricsVersion: number;
  ticketsCreated: number;
  /** Ascending, whole seconds. */
  firstResponseSecs: number[];
  /** Ascending, whole seconds. */
  resolutionSecs: number[];
  breaches: { firstResponse: number; resolution: number };
  /** `metricsDigest` of the values above. */
  digest: string;
  computedAt: Date;
}
