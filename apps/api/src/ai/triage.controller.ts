import { Controller, Get, HttpStatus, Param, Post, Res } from "@nestjs/common";
import type { TriageRequestResult, TriageSuggestionListResponse } from "@helpharbor/contracts";
import type { Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { TriageJobs } from "./triage.job";
import { toTriageSuggestion, TriageService } from "./triage.service";

function parseTicketId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Ticket");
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
}
