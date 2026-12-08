import {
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
    indexes: [{ key: { tenantId: 1, ticketId: 1, at: 1, _id: 1 }, name: "tenant_ticket_timeline" }],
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
