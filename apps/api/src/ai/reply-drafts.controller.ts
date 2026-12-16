import { Controller, Get, HttpStatus, Param, Post, Res } from "@nestjs/common";
import type { ReplyDraft, ReplyDraftListResponse } from "@helpharbor/contracts";
import type { Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RateLimit, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { ReplyDraftsService, toReplyDraft } from "./reply-drafts.service";

function parseTicketId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Ticket");
  return new ObjectId(id);
}

/** Cited reply drafts of one ticket. A draft is only text for the composer; it never changes the ticket. */
@Controller({ path: "tickets", version: "1" })
@RequirePermission("tickets:read")
export class ReplyDraftsController {
  constructor(private readonly drafts: ReplyDraftsService) {}

  @Get(":id/ai/drafts")
  async list(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReplyDraftListResponse> {
    res.setHeader("Cache-Control", "no-store");
    return { drafts: await this.drafts.list(auth, parseTicketId(id)) };
  }

  /**
   * 201 with the stored draft, whatever its status: `ready` (cited body),
   * `no_coverage` (retrieval found nothing; no model call) or `failed`.
   */
  @RequirePermission("tickets:reply")
  @RateLimit("ai")
  @Post(":id/ai/drafts")
  async create(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<ReplyDraft> {
    const doc = await this.drafts.generate(auth, parseTicketId(id));
    res.status(HttpStatus.CREATED);
    res.setHeader("Cache-Control", "no-store");
    return toReplyDraft(doc);
  }
}
