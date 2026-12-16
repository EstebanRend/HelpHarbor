import { Body, Controller, Get, HttpStatus, Param, Post, Req, Res } from "@nestjs/common";
import {
  TriageDecisionSchema,
  type TriageDecision,
  type TriageDecisionResult,
  type TriagePreview,
  type TriageRequestResult,
  type TriageSuggestionListResponse,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RateLimit, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { parseIfMatch, ticketEtag } from "../tickets/presenters";
import { TriageJobs } from "./triage.job";
import { toTriageSuggestion, TriageService } from "./triage.service";

function parseTicketId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Ticket");
  return new ObjectId(id);
}

function parseSuggestionId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Triage suggestion");
  return new ObjectId(id);
}

/** AI triage suggestions of one ticket. Suggestions never change the ticket. */
@Controller({ path: "tickets", version: "1" })
@RequirePermission("tickets:read")
export class TriageController {
  constructor(
    private readonly triage: TriageService,
    private readonly jobs: TriageJobs,
  ) {}

  @Get(":id/ai/triage")
  async list(@CurrentTenant() auth: TenantAuthContext, @Param("id") id: string): Promise<TriageSuggestionListResponse> {
    return { suggestions: await this.triage.list(auth, parseTicketId(id)) };
  }

  /** 202 with the queued job; 200 with the job already queued for this ticket. */
  @RequirePermission("tickets:reply")
  @RateLimit("ai")
  @Post(":id/ai/triage")
  async request(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TriageRequestResult> {
    const { doc, created } = await this.triage.request(auth, parseTicketId(id));
    const current = created ? await this.jobs.dispatch(doc) : doc;
    res.status(created ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return { jobId: current.jobId, suggestion: toTriageSuggestion(current) };
  }

  /** What accepting would change (priority, SLA terms), computed now; writes nothing. */
  @Get(":id/ai/triage/:suggestionId/preview")
  async preview(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Param("suggestionId") suggestionId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TriagePreview> {
    res.setHeader("Cache-Control", "no-store");
    return this.triage.preview(auth, parseTicketId(id), parseSuggestionId(suggestionId));
  }

  /**
   * Accept (needs the ticket's `If-Match`; applies the suggested priority) or
   * reject a pending suggestion. 409 `suggestion_not_pending` once decided,
   * superseded or failed; 409 `version_conflict` when the ticket moved on.
   */
  @RequirePermission("tickets:reply")
  @Post(":id/ai/triage/:suggestionId/decision")
  async decide(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Param("suggestionId") suggestionId: string,
    @Body(new ZodBodyPipe(TriageDecisionSchema)) body: TriageDecision,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<TriageDecisionResult> {
    const ticketId = parseTicketId(id);
    const result = await this.triage.decideSuggestion(
      auth,
      ticketId,
      parseSuggestionId(suggestionId),
      parseIfMatch(req.header("if-match"), id),
      body,
    );
    res.setHeader("ETag", ticketEtag(result.ticket));
    res.status(HttpStatus.OK);
    return { suggestion: toTriageSuggestion(result.suggestion), ticket: result.detail };
  }
}
