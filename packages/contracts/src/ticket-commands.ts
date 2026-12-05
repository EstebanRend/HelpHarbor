import { z } from "zod";
import { ObjectIdSchema, RoleSchema } from "./common";
import {
  MessageKindSchema,
  TicketDetailSchema,
  TicketMessageSchema,
  TicketPrioritySchema,
  TicketStatusSchema,
  type TicketStatus,
} from "./tickets";

/**
 * Status changes staff may make. `new` is only ever the first status, and
 * `closed` is final: a closed ticket accepts no reply, note or property change
 * (a customer writing back starts a follow-up ticket instead).
 * `solved → open` is only allowed inside the reopen window.
 */
export const TICKET_STATUS_TRANSITIONS: Readonly<Record<TicketStatus, readonly TicketStatus[]>> = Object.freeze({
  new: ["open", "pending_customer", "on_hold", "solved"],
  open: ["pending_customer", "on_hold", "solved"],
  pending_customer: ["open", "on_hold", "solved"],
  on_hold: ["open", "pending_customer", "solved"],
  solved: ["open", "closed"],
  closed: [],
});

export const DEFAULT_REOPEN_WINDOW_DAYS = 7;

/** Why a requested status change is refused, or null when it is allowed. */
export type StatusChangeProblem = "ticket_closed" | "invalid_transition" | "reopen_window_expired";

export interface StatusChangeContext {
  /** When the ticket was last solved; null if unknown. */
  solvedAt: Date | null;
  now: Date;
  reopenWindowDays: number;
}

export function reopenWindowEndsAt(solvedAt: Date, reopenWindowDays: number): Date {
  return new Date(solvedAt.getTime() + reopenWindowDays * 24 * 60 * 60 * 1000);
}

export function statusChangeProblem(
  from: TicketStatus,
  to: TicketStatus,
  context: StatusChangeContext,
): StatusChangeProblem | null {
  if (from === "closed") return "ticket_closed";
  if (!TICKET_STATUS_TRANSITIONS[from].includes(to)) return "invalid_transition";
  if (from === "solved" && to === "open") {
    // A solved ticket without a recorded solve time cannot prove it is inside the window.
    if (!context.solvedAt) return "reopen_window_expired";
    if (context.now.getTime() > reopenWindowEndsAt(context.solvedAt, context.reopenWindowDays).getTime()) {
      return "reopen_window_expired";
    }
  }
  return null;
}

/** Statuses an agent can move the ticket to right now (the console offers only these). */
export function allowedStatusChanges(from: TicketStatus, context: StatusChangeContext): TicketStatus[] {
  return TICKET_STATUS_TRANSITIONS[from].filter((to) => statusChangeProblem(from, to, context) === null);
}

/** Header that makes a reply or note safe to retry; one key per draft, per user. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";
export const IdempotencyKeySchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_.:-]+$/, "letters, digits, '_', '.', ':' and '-' only");

/** Response header set when a retried command returns the stored result instead of acting again. */
export const IDEMPOTENT_REPLAYED_HEADER = "idempotent-replayed";

export const REPLY_TEXT_MAX = 20_000;

/**
 * Body of `POST /api/v1/tickets/{id}/messages`; needs `If-Match` with the
 * ticket's current `ETag` and an `Idempotency-Key`.
 * `statusAfter` changes the status in the same step ("send and set pending").
 * Without it, a public reply moves a `new` ticket to `open`; notes change nothing.
 */
export const TicketReplySchema = z.strictObject({
  kind: MessageKindSchema,
  bodyText: z
    .string()
    .max(REPLY_TEXT_MAX)
    .transform((text) => text.replace(/\r\n?/g, "\n").trim())
    .pipe(z.string().min(1, "write something before sending")),
  statusAfter: TicketStatusSchema.optional(),
});
export type TicketReply = z.infer<typeof TicketReplySchema>;
export type TicketReplyInput = z.input<typeof TicketReplySchema>;

/** Response of the reply command: 201 the first time, 200 with `replayed: true` on a retry. */
export const TicketReplyResultSchema = z.object({
  replayed: z.boolean(),
  message: TicketMessageSchema,
  ticket: TicketDetailSchema,
});
export type TicketReplyResult = z.infer<typeof TicketReplyResultSchema>;

/**
 * Body of `PATCH /api/v1/tickets/{id}`; needs `If-Match`. Fields left out stay
 * as they are; `assigneeId: null` unassigns.
 */
export const TicketUpdateSchema = z
  .strictObject({
    status: TicketStatusSchema.optional(),
    priority: TicketPrioritySchema.optional(),
    assigneeId: ObjectIdSchema.nullable().optional(),
  })
  .refine((u) => u.status !== undefined || u.priority !== undefined || u.assigneeId !== undefined, {
    message: "change at least one of status, priority or assigneeId",
    path: ["status"],
  });
export type TicketUpdate = z.infer<typeof TicketUpdateSchema>;

/**
 * Extra body of `409 version_conflict`: the ticket as it is now and its latest
 * messages, so the agent can review what changed before sending again.
 */
export const VersionConflictLatestSchema = z.object({
  ticket: TicketDetailSchema,
  messages: z.array(TicketMessageSchema),
});
export type VersionConflictLatest = z.infer<typeof VersionConflictLatestSchema>;

/** Append-only ticket history, as `ticket_events.type`. */
export const TicketEventTypeSchema = z.enum([
  "ticket.created",
  "message.received",
  "message.sent",
  "note.added",
  "ticket.status_changed",
  "ticket.priority_changed",
  "ticket.assigned",
  "sla.retargeted",
  "sla.breached",
]);
export type TicketEventType = z.infer<typeof TicketEventTypeSchema>;

/** One timeline row; `from`/`to` hold statuses, priorities or assignee ids depending on `type`. */
export const TicketTimelineEntrySchema = z.object({
  id: ObjectIdSchema,
  type: TicketEventTypeSchema,
  at: z.iso.datetime(),
  actor: z.object({
    type: z.enum(["customer", "user", "system"]),
    id: ObjectIdSchema.nullable(),
    name: z.string().min(1),
  }),
  from: z.string().nullable(),
  to: z.string().nullable(),
  messageId: ObjectIdSchema.nullable(),
  reason: z.string().nullable(),
});
export type TicketTimelineEntry = z.infer<typeof TicketTimelineEntrySchema>;

/** Response of `GET /api/v1/tickets/{id}/events`, oldest first. */
export const TicketTimelineResponseSchema = z.object({
  events: z.array(TicketTimelineEntrySchema),
  nextCursor: z.string().nullable(),
});
export type TicketTimelineResponse = z.infer<typeof TicketTimelineResponseSchema>;

/** Response of `GET /api/v1/tenant/assignees`: who a ticket can be assigned to (no emails). */
export const AssigneeListResponseSchema = z.object({
  assignees: z.array(
    z.object({
      userId: ObjectIdSchema,
      displayName: z.string().min(1),
      role: RoleSchema,
    }),
  ),
});
export type AssigneeListResponse = z.infer<typeof AssigneeListResponseSchema>;
