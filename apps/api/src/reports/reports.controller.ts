import { Controller, Get, Query, Res } from "@nestjs/common";
import {
  ReportRangeQuerySchema,
  type KbGapReportResponse,
  type ReportRangeQuery,
  type SlaReconciliationResponse,
  type SlaReportResponse,
} from "@helpharbor/contracts";
import type { Response } from "express";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ZodQueryPipe } from "../http/zod-query.pipe";
import { ReportsService } from "./reports.service";

/** Reports of the active workspace, for leads and admins (`reports:read`). Never cached. */
@Controller({ path: "reports", version: "1" })
@RequirePermission("reports:read")
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get("sla")
  sla(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(ReportRangeQuerySchema)) query: ReportRangeQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SlaReportResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.reports.slaReport(auth, query);
  }

  @Get("sla/reconciliation")
  reconciliation(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(ReportRangeQuerySchema)) query: ReportRangeQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SlaReconciliationResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.reports.reconciliation(auth, query);
  }

  @Get("kb-gaps")
  kbGaps(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(ReportRangeQuerySchema)) query: ReportRangeQuery,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbGapReportResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.reports.kbGaps(auth, query);
  }
}
