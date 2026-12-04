import { Body, Controller, Get, HttpStatus, Param, Patch, Post, Query, Req, Res } from "@nestjs/common";
import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  IdempotencyKeySchema,
  MessageListQuerySchema,
  TicketListQuerySchema,
  TicketReplySchema,
  TicketUpdateSchema,
  type MessageListQuery,
  type MessageListResponse,
  type TicketDetail,
  type TicketListQuery,
  type TicketListResponse,
  type TicketReply,
  type TicketReplyResult,
  type TicketTimelineResponse,
  type TicketUpdate,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import type { CustomerDoc } from "../database/documents";
import { ApiError } from "../http/api-error";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { ZodQueryPipe } from "../http/zod-query.pipe";
import { TenancyRepository } from "../tenants/tenancy.repository";
import {
  etagMatches,
  parseIfMatch,
  ticketEtag,
  toTicketDetail,
  toTicketMessage,
  toTicketSummary,
  toTimelineEntry,
} from "./presenters";
import { TicketCommandsService } from "./ticket-commands.service";
import { TicketsRepository } from "./tickets.repository";

/** A malformed id is answered like an id from another tenant: 404, nothing revealed. */
function parseTicketId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Ticket");
  return new ObjectId(id);
}

function requireCustomer(customers: Map<string, CustomerDoc>, id: ObjectId): CustomerDoc {
  const customer = customers.get(id.toHexString());
  if (!customer) throw new Error(`ticket references missing customer ${id.toHexString()}`);
  return customer;
}

function requireIdempotencyKey(value: string | undefined): string {
  if (value === undefined || value === "") {
    throw new ApiError(
      HttpStatus.BAD_REQUEST,
      "idempotency_key_required",
      "Send an Idempotency-Key header so the message is not sent twice when retried",
    );
  }
  const parsed = IdempotencyKeySchema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(HttpStatus.BAD_REQUEST, "validation_failed", "Idempotency-Key is invalid", [
      { path: IDEMPOTENCY_KEY_HEADER, message: parsed.error.issues[0]?.message ?? "invalid" },
    ]);
  }
  return parsed.data;
}

@Controller({ path: "tickets", version: "1" })
@RequirePermission("tickets:read")
export class TicketsController {
  constructor(
    private readonly tickets: TicketsRepository,
    private readonly commands: TicketCommandsService,
    private readonly tenancy: TenancyRepository,
  ) {}

  @Get()
  async list(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(TicketListQuerySchema)) query: TicketListQuery,
  ): Promise<TicketListResponse> {
    const page = await this.tickets.listQueue(auth.tenant.id, auth.user._id, query);
    const customers = await this.tickets.customersById(auth.tenant.id, page.items.map((t) => t.customerId));
    return {
      view: query.view,
      tickets: page.items.map((ticket) => toTicketSummary(ticket, requireCustomer(customers, ticket.customerId))),
      nextCursor: page.nextCursor,
    };
  }

  /** Served with a strong `ETag`; `If-None-Match` with the current one answers 304. */
  @Get(":id")
  async detail(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    const ticket = await this.tickets.findTicket(auth.tenant.id, parseTicketId(id));
    if (!ticket) throw ApiError.notFound("Ticket");

    const etag = ticketEtag(ticket);
    res.setHeader("ETag", etag);
    // Revalidate every time: a ticket changes while an agent looks at it.
    res.setHeader("Cache-Control", "private, no-cache");
    if (etagMatches(req.header("if-none-match"), etag)) {
      res.status(304).end();
      return;
    }
    const customers = await this.tickets.customersById(auth.tenant.id, [ticket.customerId]);
    res
      .status(200)
      .json(toTicketDetail(ticket, requireCustomer(customers, ticket.customerId), this.commands.rules(new Date())));
  }

  /**
   * Changes status, priority or assignee. Needs `If-Match`; a stale version
   * answers 409 `version_conflict` with the latest ticket and messages.
   */
  @RequirePermission("tickets:reply")
  @Patch(":id")
  async update(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Body(new ZodBodyPipe(TicketUpdateSchema)) body: TicketUpdate,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TicketDetail> {
    const outcome = await this.commands.update(auth, parseTicketId(id), parseIfMatch(req.header("if-match"), id), body);
    res.setHeader("ETag", ticketEtag(outcome.ticket));
    res.status(outcome.status);
    return outcome.body;
  }

  /** Public reply or internal note. Needs `If-Match` and `Idempotency-Key`; a retry returns the stored result. */
  @RequirePermission("tickets:reply")
  @Post(":id/messages")
  async reply(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Body(new ZodBodyPipe(TicketReplySchema)) body: TicketReply,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TicketReplyResult> {
    const ticketId = parseTicketId(id);
    const key = requireIdempotencyKey(req.header(IDEMPOTENCY_KEY_HEADER));
    const outcome = await this.commands.reply(auth, ticketId, parseIfMatch(req.header("if-match"), id), key, body);
    res.setHeader("ETag", ticketEtag(outcome.ticket));
    if (outcome.replayed) res.setHeader(IDEMPOTENT_REPLAYED_HEADER, "true");
    res.status(outcome.status);
    return outcome.body;
  }

  /** The ticket's audit history (creation, messages, status, priority, assignment), oldest first. */
  @Get(":id/events")
  async events(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Query(new ZodQueryPipe(MessageListQuerySchema)) query: MessageListQuery,
  ): Promise<TicketTimelineResponse> {
    const ticketId = parseTicketId(id);
    const ticket = await this.tickets.findTicket(auth.tenant.id, ticketId);
    if (!ticket) throw ApiError.notFound("Ticket");
    const page = await this.tickets.listEvents(auth.tenant.id, ticketId, query);

    const userIds = page.items.flatMap((e) => (e.actor.type === "user" ? [e.actor.id] : []));
    const customerIds = page.items.flatMap((e) => (e.actor.type === "customer" ? [e.actor.id] : []));
    const names = new Map(await this.tenancy.displayNames(userIds));
    for (const [cid, customer] of await this.tickets.customersById(auth.tenant.id, customerIds)) {
      names.set(cid, customer.displayName);
    }
    return { events: page.items.map((e) => toTimelineEntry(e, names)), nextCursor: page.nextCursor };
  }

  @Get(":id/messages")
  async messages(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Query(new ZodQueryPipe(MessageListQuerySchema)) query: MessageListQuery,
  ): Promise<MessageListResponse> {
    const ticketId = parseTicketId(id);
    const ticket = await this.tickets.findTicket(auth.tenant.id, ticketId);
    if (!ticket) throw ApiError.notFound("Ticket");
    const page = await this.tickets.listMessages(auth.tenant.id, ticketId, query);
    return { messages: page.items.map(toTicketMessage), nextCursor: page.nextCursor };
  }
}
