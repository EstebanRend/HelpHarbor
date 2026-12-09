import { Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Res } from "@nestjs/common";
import { JobListQuerySchema, type JobListQuery, type JobListResponse, type JobRun } from "@helpharbor/contracts";
import type { Response } from "express";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ZodQueryPipe } from "../http/zod-query.pipe";
import { JobsService } from "./jobs.service";

/** Status of background jobs in the active workspace, and the dead-letter list. */
@Controller({ path: "jobs", version: "1" })
@RequirePermission("tickets:read")
export class JobsController {
  constructor(private readonly jobs: JobsService) {}

  /** Leads and admins: jobs newest first; `?state=dead_letter` is the dead-letter list. */
  @RequirePermission("jobs:manage")
  @Get()
  list(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(JobListQuerySchema)) query: JobListQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<JobListResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.jobs.list(auth, query);
  }

  /** Any staff member: progress of one job, e.g. the `jobId` returned when triage was requested. */
  @Get(":jobId")
  get(@CurrentTenant() auth: TenantAuthContext, @Param("jobId") jobId: string, @Res({ passthrough: true }) res: Response): Promise<JobRun> {
    res.setHeader("Cache-Control", "no-store");
    return this.jobs.get(auth, jobId);
  }

  /** 202 with the job back in `queued` (or already finished, when jobs run inline). */
  @RequirePermission("jobs:manage")
  @Post(":jobId/retry")
  @HttpCode(HttpStatus.ACCEPTED)
  retry(@CurrentTenant() auth: TenantAuthContext, @Param("jobId") jobId: string): Promise<JobRun> {
    return this.jobs.retry(auth, jobId);
  }
}
