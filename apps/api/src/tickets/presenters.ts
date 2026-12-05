import {
  allowedStatusChanges,
  type CustomerSummary,
  type TicketDetail,
  type TicketMessage,
  type TicketSummary,
  type TicketTimelineEntry,
} from "@helpharbor/contracts";
import { ObjectId } from "mongodb";
import type { CustomerDoc, MessageDoc, TicketDoc, TicketEventDoc } from "../database/documents";
import { toTicketSla } from "../sla/sla-terms";

export function toCustomerSummary(customer: CustomerDoc): CustomerSummary {
  return { id: customer._id.toHexString(), email: customer.emailNormalized, displayName: customer.displayName };
}

export function toTicketSummary(ticket: TicketDoc, customer: CustomerDoc): TicketSummary {
  return {
    id: ticket._id.toHexString(),
    number: ticket.number,
    subject: ticket.subject,
    status: ticket.status,
    priority: ticket.priority,
    channel: ticket.channel,
    customer: toCustomerSummary(customer),
    assigneeId: ticket.assigneeId?.toHexString() ?? null,
    messageCount: ticket.messageCount,
    version: ticket.version,
    createdAt: ticket.createdAt.toISOString(),
    lastActivityAt: ticket.lastActivityAt.toISOString(),
    sla: ticket.sla ? toTicketSla(ticket.sla) : null,
  };
}

/** Workspace rules that shape what the detail view offers. */
export interface TicketRules {
  now: Date;
  reopenWindowDays: number;
}

/**
 * Start of the reopen window. Tickets solved before solve times were recorded
 * count from their last update, which is when they were solved or later.
 */
export function effectiveSolvedAt(ticket: Pick<TicketDoc, "status" | "solvedAt" | "updatedAt">): Date | null {
  if (ticket.solvedAt) return ticket.solvedAt;
  return ticket.status === "solved" ? ticket.updatedAt : null;
}

export function toTicketDetail(ticket: TicketDoc, customer: CustomerDoc, rules: TicketRules): TicketDetail {
  const solvedAt = effectiveSolvedAt(ticket);
  return {
    ...toTicketSummary(ticket, customer),
    followUpOfTicketId: ticket.followUpOfTicketId?.toHexString() ?? null,
    updatedAt: ticket.updatedAt.toISOString(),
    firstRespondedAt: ticket.firstRespondedAt?.toISOString() ?? null,
    solvedAt: solvedAt?.toISOString() ?? null,
    allowedStatuses: allowedStatusChanges(ticket.status, { solvedAt, ...rules }),
  };
}

/** The reply token and mail headers are internal threading data and are not exposed. */
export function toTicketMessage(message: MessageDoc): TicketMessage {
  return {
    id: message._id.toHexString(),
    ticketId: message.ticketId.toHexString(),
    kind: message.kind,
    direction: message.direction,
    authorType: message.authorType,
    authorName: message.authorName,
    subject: message.subject,
    bodyText: message.bodyText,
    bodyHtml: message.bodyHtml,
    occurredAt: message.occurredAt.toISOString(),
    receivedAt: message.receivedAt.toISOString(),
  };
}

function asText(value: unknown): string | null {
  if (value instanceof ObjectId) return value.toHexString();
  return typeof value === "string" ? value : null;
}

/**
 * One row of the ticket timeline. `names` maps user and customer ids to
 * display names; anyone missing (e.g. a removed user) shows as "Former member".
 */
export function toTimelineEntry(event: TicketEventDoc, names: ReadonlyMap<string, string>): TicketTimelineEntry {
  const payload = event.payload;
  const actorId = event.actor.type === "system" ? null : event.actor.id.toHexString();
  const actorName =
    event.actor.type === "system"
      ? "HelpHarbor"
      : (names.get(actorId!) ?? (event.actor.type === "customer" ? "Customer" : "Former member"));
  return {
    id: event._id.toHexString(),
    type: event.type,
    at: event.at.toISOString(),
    actor: { type: event.actor.type, id: actorId, name: actorName },
    from: asText(payload.from),
    to: asText(event.type === "ticket.created" ? payload.status : payload.to),
    messageId: asText(payload.messageId),
    reason: asText(payload.reason) ?? asText(payload.thread),
  };
}

/** Strong validator for one ticket version; any change to the ticket bumps `version`. */
export function ticketEtag(ticket: TicketDoc): string {
  return `"${ticket._id.toHexString()}.${ticket.version}"`;
}

export type IfMatch =
  | { state: "missing" }
  | { state: "unusable" }
  | { state: "version"; version: number };

/**
 * Reads `If-Match` for one ticket. Only a single strong validator of this
 * ticket counts: `*`, weak tags, lists and other tickets' tags cannot say which
 * version the agent saw.
 */
export function parseIfMatch(header: string | undefined, ticketId: string): IfMatch {
  if (header === undefined || header.trim() === "") return { state: "missing" };
  const match = /^"([a-f0-9]{24})\.([1-9][0-9]{0,9})"$/.exec(header.trim());
  if (!match || match[1] !== ticketId) return { state: "unusable" };
  return { state: "version", version: Number(match[2]) };
}

/** RFC 9110 `If-None-Match`: weak comparison, `*` matches any current representation. */
export function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag);
}
