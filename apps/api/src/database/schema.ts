import {
  AiProviderNameSchema,
  DRAFT_BODY_MAX,
  DRAFT_FAILURE_CODES,
  DRAFT_SOURCES_MAX,
  KB_CHUNK_MAX_CHARS,
  KB_RETRIEVAL_MODES,
  REPLY_DRAFT_STATUSES,
  JOB_HISTORY_LIMIT,
  JOB_KINDS,
  JOB_MAX_ATTEMPTS_LIMIT,
  JOB_STATES,
  KB_BODY_MAX,
  KB_REVIEW_NOTE_MAX,
  KB_TITLE_MAX,
  KB_VERSION_STATUSES,
  MACRO_BODY_MAX,
  MACRO_NAME_MAX,
  MACRO_VARIABLE_NAMES,
  MessageAuthorTypeSchema,
  MessageKindSchema,
  RoleSchema,
  SLA_HOLIDAYS_MAX,
  SLA_TARGETS,
  SLA_TARGET_MAX_MINUTES,
  SLA_WEEKDAYS,
  SLA_WINDOWS_PER_DAY_MAX,
  ThreadMatchSchema,
  TicketEventTypeSchema,
  TicketPrioritySchema,
  TicketStatusSchema,
  TRIAGE_CATEGORY_IDS,
  TRIAGE_FAILURE_CODES,
  TRIAGE_SUGGESTION_STATUSES,
  TRIAGE_DECISION_REASON_MAX,
} from "@helpharbor/contracts";
import type { Db, Document, IndexDescription } from "mongodb";
import { Collections } from "./documents";

interface CollectionSpec {
  validator: Document;
  indexes: IndexDescription[];
}

const objectId = { bsonType: "objectId" };
const date = { bsonType: "date" };
const nullableObjectId = { bsonType: ["objectId", "null"] };
const plainObject = { bsonType: "object" };
const positiveInt = { bsonType: ["int", "long"], minimum: 1 };
const targetMinutes = { bsonType: ["int", "long"], minimum: 1, maximum: SLA_TARGET_MAX_MINUTES };
const slaTarget = {
  bsonType: "object",
  required: ["targetMins", "clock", "dueAt", "breachedAt"],
  additionalProperties: false,
  properties: {
    targetMins: targetMinutes,
    clock: {
      bsonType: "object",
      required: ["state", "consumedMs", "since"],
      additionalProperties: false,
      properties: {
        state: { enum: ["running", "paused", "stopped"] },
        consumedMs: { bsonType: ["int", "long", "double"], minimum: 0 },
        since: date,
      },
    },
    dueAt: { bsonType: ["date", "null"] },
    breachedAt: { bsonType: ["date", "null"] },
  },
};
const wallTime = { bsonType: "string", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$|^24:00$" };
const dayWindows = {
  bsonType: "array",
  maxItems: SLA_WINDOWS_PER_DAY_MAX,
  items: {
    bsonType: "object",
    required: ["start", "end"],
    additionalProperties: false,
    properties: { start: wallTime, end: wallTime },
  },
};

/**
 * Collection-level JSON Schema validators and indexes. Validators are a last
 * line of defence under the Zod checks in the API; `tenantId` leads every
 * compound index on tenant-owned data so a future shard key of
 * `{ tenantId: 1, _id: 1 }` stays possible.
 */
export const COLLECTION_SPECS: Readonly<Record<string, CollectionSpec>> = {
  [Collections.tenants]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["slug", "name", "timezone", "createdAt"],
        properties: {
          slug: { bsonType: "string", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$", minLength: 3, maxLength: 40 },
          name: { bsonType: "string", minLength: 1 },
          timezone: { bsonType: "string", minLength: 1 },
          createdAt: date,
        },
      },
    },
    indexes: [{ key: { slug: 1 }, name: "slug_unique", unique: true }],
  },
  [Collections.users]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["emailNormalized", "displayName", "passwordHash", "disabledAt", "createdAt"],
        properties: {
          emailNormalized: { bsonType: "string", minLength: 3 },
          displayName: { bsonType: "string", minLength: 1 },
          passwordHash: { bsonType: "string", pattern: "^\\$argon2id\\$" },
          disabledAt: { bsonType: ["date", "null"] },
          createdAt: date,
        },
      },
    },
    indexes: [{ key: { emailNormalized: 1 }, name: "email_unique", unique: true }],
  },
  [Collections.memberships]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "userId", "role", "createdAt"],
        properties: {
          tenantId: objectId,
          userId: objectId,
          role: { enum: [...RoleSchema.options] },
          createdAt: date,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, userId: 1 }, name: "tenant_user_unique", unique: true },
      { key: { userId: 1 }, name: "user" },
    ],
  },
  [Collections.sessions]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tokenHash", "userId", "activeTenantId", "csrfToken", "createdAt", "lastSeenAt", "expiresAt"],
        properties: {
          tokenHash: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
          userId: objectId,
          activeTenantId: { bsonType: ["objectId", "null"] },
          csrfToken: { bsonType: "string", minLength: 32 },
          createdAt: date,
          lastSeenAt: date,
          absoluteExpiresAt: date,
          expiresAt: date,
        },
      },
    },
    indexes: [
      { key: { tokenHash: 1 }, name: "token_unique", unique: true },
      { key: { expiresAt: 1 }, name: "expires_ttl", expireAfterSeconds: 0 },
      { key: { userId: 1 }, name: "user" },
    ],
  },
  [Collections.counters]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "name", "seq"],
        properties: {
          tenantId: objectId,
          name: { enum: ["ticket"] },
          seq: { bsonType: ["int", "long"], minimum: 1 },
        },
      },
    },
    indexes: [{ key: { tenantId: 1, name: 1 }, name: "tenant_name_unique", unique: true }],
  },
  [Collections.customers]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "emailNormalized", "displayName", "createdAt"],
        properties: {
          tenantId: objectId,
          emailNormalized: { bsonType: "string", minLength: 3 },
          displayName: { bsonType: "string", minLength: 1 },
          createdAt: date,
        },
      },
    },
    indexes: [{ key: { tenantId: 1, emailNormalized: 1 }, name: "tenant_email_unique", unique: true }],
  },
  [Collections.tickets]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "number", "subject", "status", "priority", "channel", "customerId", "assigneeId",
          "replyToken", "followUpOfTicketId", "messageCount", "version", "createdAt", "updatedAt", "lastActivityAt",
        ],
        properties: {
          tenantId: objectId,
          number: { bsonType: ["int", "long"], minimum: 1 },
          subject: { bsonType: "string", minLength: 1 },
          status: { enum: [...TicketStatusSchema.options] },
          priority: { enum: [...TicketPrioritySchema.options] },
          channel: { enum: ["email"] },
          customerId: objectId,
          assigneeId: nullableObjectId,
          replyToken: { bsonType: "string", pattern: "^[a-z2-7]{26}$" },
          followUpOfTicketId: nullableObjectId,
          messageCount: { bsonType: ["int", "long"], minimum: 0 },
          firstRespondedAt: { bsonType: ["date", "null"] },
          solvedAt: { bsonType: ["date", "null"] },
          sla: {
            bsonType: ["object", "null"],
            required: [
              "priority", "policyVersion", "calendarVersion", "firstResponseMins", "resolutionMins",
              "startedAt", "firstResponseDueAt", "resolutionDueAt",
            ],
            properties: {
              priority: { enum: [...TicketPrioritySchema.options] },
              policyVersion: positiveInt,
              calendarVersion: positiveInt,
              firstResponseMins: targetMinutes,
              resolutionMins: targetMinutes,
              startedAt: date,
              firstResponseDueAt: date,
              resolutionDueAt: date,
              firstResponse: slaTarget,
              resolution: slaTarget,
            },
          },
          slaNextCheckAt: { bsonType: ["date", "null"] },
          version: { bsonType: ["int", "long"], minimum: 1 },
          createdAt: date,
          updatedAt: date,
          lastActivityAt: date,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, number: 1 }, name: "tenant_number_unique", unique: true },
      { key: { tenantId: 1, replyToken: 1 }, name: "tenant_reply_token_unique", unique: true },
      // Queue views: status filter, then newest activity first with _id as the tie-breaker.
      { key: { tenantId: 1, status: 1, lastActivityAt: -1, _id: -1 }, name: "tenant_status_activity" },
      { key: { tenantId: 1, assigneeId: 1, status: 1, lastActivityAt: -1, _id: -1 }, name: "tenant_assignee_activity" },
      // Breach-check job: tickets whose earliest open SLA due time has passed.
      {
        key: { tenantId: 1, slaNextCheckAt: 1 },
        name: "tenant_sla_next_check",
        partialFilterExpression: { slaNextCheckAt: { $type: "date" } },
      },
    ],
  },
  [Collections.messages]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "ticketId", "kind", "direction", "authorType", "authorName", "subject", "bodyText",
          "bodyHtml", "externalMessageId", "threadRefs", "occurredAt", "receivedAt",
        ],
        properties: {
          tenantId: objectId,
          ticketId: objectId,
          kind: { enum: [...MessageKindSchema.options] },
          direction: { enum: ["inbound", "outbound"] },
          authorType: { enum: [...MessageAuthorTypeSchema.options] },
          authorCustomerId: nullableObjectId,
          authorUserId: nullableObjectId,
          authorName: { bsonType: "string", minLength: 1 },
          subject: { bsonType: "string" },
          bodyText: { bsonType: "string" },
          bodyHtml: { bsonType: ["string", "null"] },
          externalMessageId: { bsonType: ["string", "null"] },
          threadRefs: { bsonType: "array", items: { bsonType: "string" } },
          contentHash: { bsonType: ["string", "null"] },
          threadMatch: { enum: [...ThreadMatchSchema.options, null] },
          idempotencyKey: { bsonType: ["string", "null"], minLength: 8, maxLength: 128 },
          requestHash: { bsonType: ["string", "null"], pattern: "^[a-f0-9]{64}$" },
          occurredAt: date,
          receivedAt: date,
        },
      },
    },
    indexes: [
      {
        key: { tenantId: 1, externalMessageId: 1 },
        name: "tenant_external_id_unique",
        unique: true,
        // Agent replies have no external id; only inbound mail is deduplicated.
        partialFilterExpression: { externalMessageId: { $type: "string" } },
      },
      {
        // Retried agent replies and notes: one message per author and Idempotency-Key.
        key: { tenantId: 1, authorUserId: 1, idempotencyKey: 1 },
        name: "tenant_author_idempotency_unique",
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: "string" } },
      },
      { key: { tenantId: 1, ticketId: 1, occurredAt: 1, _id: 1 }, name: "tenant_ticket_conversation" },
      { key: { tenantId: 1, threadRefs: 1 }, name: "tenant_thread_refs" },
    ],
  },
  [Collections.ticketEvents]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "ticketId", "type", "actor", "at", "payload"],
        properties: {
          tenantId: objectId,
          ticketId: objectId,
          type: { enum: [...TicketEventTypeSchema.options] },
          actor: {
            bsonType: "object",
            required: ["type"],
            properties: { type: { enum: ["customer", "user", "system"] }, id: objectId },
          },
          at: date,
          payload: plainObject,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, ticketId: 1, at: 1, _id: 1 }, name: "tenant_ticket_timeline" },
      // Reports read the events of a period by type.
      { key: { tenantId: 1, type: 1, at: 1 }, name: "tenant_type_at" },
    ],
  },
  [Collections.outboxEvents]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "type", "aggregateId", "payload", "createdAt", "publishedAt"],
        properties: {
          tenantId: objectId,
          type: { enum: ["ticket.created", "ticket.updated", "message.created", "sla.breached"] },
          aggregateId: objectId,
          payload: plainObject,
          createdAt: date,
          publishedAt: { bsonType: ["date", "null"] },
          claimedBy: { bsonType: "string", minLength: 1, maxLength: 100 },
          claimedUntil: date,
        },
      },
    },
    indexes: [
      // Read by the relay across tenants: oldest unpublished events first.
      { key: { publishedAt: 1, createdAt: 1, _id: 1 }, name: "publish_queue" },
    ],
  },
  [Collections.macros]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "name", "nameKey", "bodyText", "kind", "statusAfter", "variables", "version",
          "createdBy", "updatedBy", "createdAt", "updatedAt",
        ],
        properties: {
          tenantId: objectId,
          name: { bsonType: "string", minLength: 1, maxLength: MACRO_NAME_MAX },
          nameKey: { bsonType: "string", minLength: 1, maxLength: MACRO_NAME_MAX },
          bodyText: { bsonType: "string", minLength: 1, maxLength: MACRO_BODY_MAX },
          kind: { enum: [...MessageKindSchema.options] },
          statusAfter: { enum: [...TicketStatusSchema.options.filter((s) => s !== "new"), null] },
          variables: { bsonType: "array", items: { enum: [...MACRO_VARIABLE_NAMES] } },
          version: { bsonType: ["int", "long"], minimum: 1 },
          createdBy: nullableObjectId,
          updatedBy: nullableObjectId,
          createdAt: date,
          updatedAt: date,
        },
      },
    },
    indexes: [{ key: { tenantId: 1, nameKey: 1 }, name: "tenant_name_unique", unique: true }],
  },
  // Append-only: the API only ever inserts the next version (see SlaService).
  [Collections.slaCalendars]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "version", "timeZone", "weekly", "holidays", "createdBy", "createdAt"],
        properties: {
          tenantId: objectId,
          version: positiveInt,
          timeZone: { bsonType: "string", minLength: 1, maxLength: 64 },
          weekly: {
            bsonType: "object",
            required: [...SLA_WEEKDAYS],
            additionalProperties: false,
            properties: Object.fromEntries(SLA_WEEKDAYS.map((day) => [day, dayWindows])),
          },
          holidays: {
            bsonType: "array",
            maxItems: SLA_HOLIDAYS_MAX,
            items: { bsonType: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
          },
          createdBy: nullableObjectId,
          createdAt: date,
        },
      },
    },
    indexes: [{ key: { tenantId: 1, version: -1 }, name: "tenant_version_unique", unique: true }],
  },
  [Collections.slaPolicies]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: ["tenantId", "priority", "version", "firstResponseMins", "resolutionMins", "createdBy", "createdAt"],
        properties: {
          tenantId: objectId,
          priority: { enum: [...TicketPrioritySchema.options] },
          version: positiveInt,
          firstResponseMins: targetMinutes,
          resolutionMins: targetMinutes,
          createdBy: nullableObjectId,
          createdAt: date,
        },
      },
    },
    indexes: [{ key: { tenantId: 1, priority: 1, version: -1 }, name: "tenant_priority_version_unique", unique: true }],
  },
  // Append-only; the unique index is what makes each breach recorded exactly once.
  [Collections.slaBreaches]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "ticketId", "target", "priority", "policyVersion", "calendarVersion", "targetMins",
          "breachedAt", "detectedAt", "detectedBy",
        ],
        properties: {
          tenantId: objectId,
          ticketId: objectId,
          target: { enum: [...SLA_TARGETS] },
          priority: { enum: [...TicketPrioritySchema.options] },
          policyVersion: positiveInt,
          calendarVersion: positiveInt,
          targetMins: targetMinutes,
          breachedAt: date,
          detectedAt: date,
          detectedBy: { enum: ["job", "command"] },
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, ticketId: 1, target: 1 }, name: "tenant_ticket_target_unique", unique: true },
      { key: { tenantId: 1, breachedAt: -1 }, name: "tenant_breached_at" },
    ],
  },
  [Collections.kbArticles]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "title", "latestVersion", "latestStatus", "publishedVersion", "publishedTitle", "version",
          "createdBy", "createdAt", "updatedAt",
        ],
        properties: {
          tenantId: objectId,
          title: { bsonType: "string", minLength: 1, maxLength: KB_TITLE_MAX },
          latestVersion: positiveInt,
          latestStatus: { enum: KB_VERSION_STATUSES.filter((s) => s !== "superseded") },
          publishedVersion: { bsonType: ["int", "long", "null"], minimum: 1 },
          publishedTitle: { bsonType: ["string", "null"], maxLength: KB_TITLE_MAX },
          version: positiveInt,
          createdBy: nullableObjectId,
          createdAt: date,
          updatedAt: date,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, updatedAt: -1, _id: -1 }, name: "tenant_updated" },
      { key: { tenantId: 1, latestStatus: 1, updatedAt: -1 }, name: "tenant_status_updated" },
    ],
  },
  [Collections.kbArticleVersions]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "articleId", "number", "status", "title", "bodyMarkdown", "createdBy", "createdAt", "editedBy",
          "editedAt", "submittedAt", "reviewNote", "reviewedBy", "publishedAt",
        ],
        properties: {
          tenantId: objectId,
          articleId: objectId,
          number: positiveInt,
          status: { enum: [...KB_VERSION_STATUSES] },
          title: { bsonType: "string", minLength: 1, maxLength: KB_TITLE_MAX },
          bodyMarkdown: { bsonType: "string", minLength: 1, maxLength: KB_BODY_MAX },
          createdBy: nullableObjectId,
          createdAt: date,
          editedBy: nullableObjectId,
          editedAt: date,
          submittedAt: { bsonType: ["date", "null"] },
          reviewNote: { bsonType: ["string", "null"], maxLength: KB_REVIEW_NOTE_MAX },
          reviewedBy: nullableObjectId,
          publishedAt: { bsonType: ["date", "null"] },
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, articleId: 1, number: 1 }, name: "tenant_article_number_unique", unique: true },
      // Later retrieval reads published versions only.
      { key: { tenantId: 1, status: 1 }, name: "tenant_status" },
    ],
  },
  [Collections.kbChunks]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "articleId", "articleVersion", "status", "index", "title", "heading", "text", "terms", "textHash",
          "embeddingModel", "embedding", "embeddedAt", "createdAt",
        ],
        properties: {
          tenantId: objectId,
          articleId: objectId,
          articleVersion: positiveInt,
          status: { enum: ["published"] },
          index: { bsonType: ["int", "long"], minimum: 0 },
          title: { bsonType: "string", minLength: 1, maxLength: KB_TITLE_MAX },
          heading: { bsonType: "string" },
          text: { bsonType: "string", minLength: 1, maxLength: KB_CHUNK_MAX_CHARS },
          terms: { bsonType: "array", items: { bsonType: "string" } },
          textHash: { bsonType: "string", pattern: "^[a-f0-9]{64}$" },
          embeddingModel: { bsonType: ["string", "null"] },
          embedding: { bsonType: ["array", "null"], items: { bsonType: ["double", "int"] } },
          embeddedAt: { bsonType: ["date", "null"] },
          createdAt: date,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, articleId: 1, index: 1 }, name: "tenant_article_index_unique", unique: true },
      // Retrieval always filters on workspace and status; the embedder looks for chunks of another model.
      { key: { tenantId: 1, status: 1, embeddingModel: 1 }, name: "tenant_status_model" },
      { key: { embeddingModel: 1, _id: 1 }, name: "model_id" },
    ],
  },
  [Collections.replyDrafts]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "ticketId", "ticketVersion", "status", "body", "citations", "uncitedSentences", "unsupportedQuestions",
          "failureCode", "retrieval", "model", "requestedBy", "createdAt",
        ],
        properties: {
          tenantId: objectId,
          ticketId: objectId,
          ticketVersion: positiveInt,
          status: { enum: [...REPLY_DRAFT_STATUSES] },
          body: { bsonType: ["string", "null"], maxLength: DRAFT_BODY_MAX },
          citations: {
            bsonType: "array",
            maxItems: DRAFT_SOURCES_MAX,
            items: {
              bsonType: "object",
              required: ["marker", "articleId", "articleVersion", "chunkId", "heading", "excerpt"],
              additionalProperties: false,
              properties: {
                marker: { bsonType: ["int", "long"], minimum: 1, maximum: DRAFT_SOURCES_MAX },
                articleId: objectId,
                articleVersion: positiveInt,
                chunkId: objectId,
                heading: { bsonType: "string" },
                excerpt: { bsonType: "string", maxLength: KB_CHUNK_MAX_CHARS },
              },
            },
          },
          uncitedSentences: { bsonType: "array", items: { bsonType: "string" } },
          unsupportedQuestions: { bsonType: "array", maxItems: 5, items: { bsonType: "string" } },
          failureCode: { enum: [...DRAFT_FAILURE_CODES, null] },
          retrieval: {
            bsonType: "object",
            required: ["mode", "embeddingModel", "queryTerms", "candidates"],
            properties: {
              mode: { enum: [...KB_RETRIEVAL_MODES] },
              embeddingModel: { bsonType: ["string", "null"] },
              queryTerms: { bsonType: "array", maxItems: 20, items: { bsonType: "string" } },
              candidates: { bsonType: "array", maxItems: DRAFT_SOURCES_MAX },
            },
          },
          model: {
            bsonType: ["object", "null"],
            required: ["provider", "modelId", "promptVersion", "inputTokens", "outputTokens", "latencyMs"],
            properties: {
              provider: { enum: [...AiProviderNameSchema.options] },
              modelId: { bsonType: "string" },
              promptVersion: { bsonType: "string" },
              inputTokens: { bsonType: ["int", "long", "null"], minimum: 0 },
              outputTokens: { bsonType: ["int", "long", "null"], minimum: 0 },
              latencyMs: { bsonType: ["int", "long", "double"], minimum: 0 },
            },
          },
          requestedBy: objectId,
          createdAt: date,
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, ticketId: 1, createdAt: -1 }, name: "tenant_ticket_created" },
      // The KB gap report reads no-coverage drafts of a period.
      { key: { tenantId: 1, status: 1, createdAt: -1 }, name: "tenant_status_created" },
    ],
  },
  [Collections.triageSuggestions]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "ticketId", "ticketVersion", "jobId", "status", "source", "ruleId", "categoryId", "priority",
          "language", "confidence", "reasons", "failureCode", "model", "requestedBy", "requestedAt", "completedAt",
        ],
        properties: {
          tenantId: objectId,
          ticketId: objectId,
          ticketVersion: { bsonType: ["int", "long", "null"], minimum: 1 },
          jobId: { bsonType: "string", minLength: 1 },
          status: { enum: [...TRIAGE_SUGGESTION_STATUSES] },
          source: { enum: ["rules", "model", null] },
          ruleId: { bsonType: ["string", "null"] },
          categoryId: { enum: [...TRIAGE_CATEGORY_IDS, null] },
          priority: { enum: [...TicketPrioritySchema.options, null] },
          language: { bsonType: ["string", "null"], pattern: "^(?:[a-z]{2}|und)$" },
          confidence: { bsonType: ["double", "int", "null"], minimum: 0, maximum: 1 },
          reasons: { bsonType: "array", maxItems: 3, items: { bsonType: "string" } },
          failureCode: { enum: [...TRIAGE_FAILURE_CODES, null] },
          model: {
            bsonType: ["object", "null"],
            required: ["provider", "modelId", "promptVersion", "inputTokens", "outputTokens", "latencyMs"],
            properties: {
              provider: { enum: [...AiProviderNameSchema.options] },
              modelId: { bsonType: "string" },
              promptVersion: { bsonType: "string" },
              inputTokens: { bsonType: ["int", "long", "null"], minimum: 0 },
              outputTokens: { bsonType: ["int", "long", "null"], minimum: 0 },
              latencyMs: { bsonType: ["int", "long", "double"], minimum: 0 },
            },
          },
          decision: {
            bsonType: ["object", "null"],
            required: ["decision", "decidedBy", "decidedAt", "reason", "appliedPriority"],
            additionalProperties: false,
            properties: {
              decision: { enum: ["accept", "reject"] },
              decidedBy: objectId,
              decidedAt: date,
              reason: { bsonType: ["string", "null"], maxLength: TRIAGE_DECISION_REASON_MAX },
              appliedPriority: { bsonType: "bool" },
            },
          },
          requestedBy: objectId,
          requestedAt: date,
          completedAt: { bsonType: ["date", "null"] },
        },
      },
    },
    indexes: [
      { key: { tenantId: 1, ticketId: 1, requestedAt: -1 }, name: "tenant_ticket_requested" },
      {
        key: { tenantId: 1, ticketId: 1 },
        name: "tenant_ticket_one_queued",
        unique: true,
        partialFilterExpression: { status: "queued" },
      },
      { key: { jobId: 1 }, name: "job_id_unique", unique: true },
    ],
  },
  [Collections.jobRuns]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "jobId", "tenantId", "kind", "subject", "resourceId", "state", "attempts", "maxAttempts", "manualRetries",
          "lastError", "nextAttemptAt", "history", "requestId", "createdAt", "updatedAt", "completedAt", "deadLetteredAt",
        ],
        properties: {
          jobId: { bsonType: "string", minLength: 1, maxLength: 100 },
          tenantId: objectId,
          kind: { enum: [...JOB_KINDS] },
          subject: {
            bsonType: "object",
            required: ["type", "id"],
            additionalProperties: false,
            properties: { type: { enum: ["ticket"] }, id: objectId },
          },
          resourceId: objectId,
          state: { enum: [...JOB_STATES] },
          attempts: { bsonType: ["int", "long"], minimum: 0, maximum: JOB_MAX_ATTEMPTS_LIMIT },
          maxAttempts: { bsonType: ["int", "long"], minimum: 1, maximum: JOB_MAX_ATTEMPTS_LIMIT },
          manualRetries: { bsonType: ["int", "long"], minimum: 0 },
          lastError: {
            bsonType: ["object", "null"],
            required: ["code", "attempt", "at"],
            additionalProperties: false,
            properties: { code: { bsonType: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" }, attempt: positiveInt, at: date },
          },
          nextAttemptAt: { bsonType: ["date", "null"] },
          history: {
            bsonType: "array",
            maxItems: JOB_HISTORY_LIMIT,
            items: {
              bsonType: "object",
              required: ["attempt", "startedAt", "finishedAt", "durationMs", "outcome", "errorCode"],
              additionalProperties: false,
              properties: {
                attempt: positiveInt,
                startedAt: date,
                finishedAt: date,
                durationMs: { bsonType: ["int", "long", "double"], minimum: 0 },
                outcome: { enum: ["completed", "failed"] },
                errorCode: { bsonType: ["string", "null"], pattern: "^[a-z][a-z0-9_]{0,63}$" },
              },
            },
          },
          requestId: { bsonType: ["string", "null"], maxLength: 64 },
          createdAt: date,
          updatedAt: date,
          completedAt: { bsonType: ["date", "null"] },
          deadLetteredAt: { bsonType: ["date", "null"] },
        },
      },
    },
    indexes: [
      { key: { jobId: 1 }, name: "job_id_unique", unique: true },
      { key: { tenantId: 1, state: 1, _id: -1 }, name: "tenant_state_newest" },
      { key: { tenantId: 1, _id: -1 }, name: "tenant_newest" },
    ],
  },
  [Collections.reportRollups]: {
    validator: {
      $jsonSchema: {
        bsonType: "object",
        required: [
          "tenantId", "date", "timeZone", "metricsVersion", "ticketsCreated", "firstResponseSecs", "resolutionSecs", "breaches",
          "digest", "computedAt",
        ],
        additionalProperties: false,
        properties: {
          _id: objectId,
          tenantId: objectId,
          date: { bsonType: "string", pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}$" },
          timeZone: { bsonType: "string", minLength: 1, maxLength: 64 },
          metricsVersion: positiveInt,
          ticketsCreated: { bsonType: ["int", "long"], minimum: 0 },
          firstResponseSecs: { bsonType: "array", items: { bsonType: ["int", "long", "double"], minimum: 0 } },
          resolutionSecs: { bsonType: "array", items: { bsonType: ["int", "long", "double"], minimum: 0 } },
          breaches: {
            bsonType: "object",
            required: ["firstResponse", "resolution"],
            additionalProperties: false,
            properties: {
              firstResponse: { bsonType: ["int", "long"], minimum: 0 },
              resolution: { bsonType: ["int", "long"], minimum: 0 },
            },
          },
          digest: { bsonType: "string", pattern: "^[0-9a-f]{64}$" },
          computedAt: date,
        },
      },
    },
    indexes: [{ key: { tenantId: 1, date: 1 }, name: "tenant_date_unique", unique: true }],
  },
};

/** Creates missing collections, (re)applies validators and builds indexes. Safe to run repeatedly. */
export async function ensureCollections(db: Db): Promise<void> {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  for (const [name, spec] of Object.entries(COLLECTION_SPECS)) {
    if (existing.has(name)) {
      await db.command({ collMod: name, validator: spec.validator, validationLevel: "strict" });
    } else {
      await db.createCollection(name, { validator: spec.validator, validationLevel: "strict" });
    }
    await db.collection(name).createIndexes(spec.indexes);
  }
}
