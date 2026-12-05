import { Body, Controller, Get, HttpStatus, Param, Put, Req, Res } from "@nestjs/common";
import {
  SlaCalendarInputSchema,
  SlaPolicyInputSchema,
  TicketPrioritySchema,
  slaCalendarEtag,
  slaPolicyEtag,
  type SlaCalendarInput,
  type SlaCalendarResponse,
  type SlaPolicy,
  type SlaPolicyInput,
  type SlaPolicyListResponse,
  type TicketPriority,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { toSlaCalendar, toSlaPolicy } from "./sla-terms";
import { SlaService } from "./sla.service";

/**
 * Reads `If-Match` for a versioned SLA resource. The tag must be exactly the
 * `ETag` the API sent (version 0 before the first save); `*`, weak tags and
 * lists cannot say which version the admin saw.
 */
export function requireSlaVersion(header: string | undefined, etagOf: (version: number) => string): number {
  if (header === undefined || header.trim() === "") {
    throw new ApiError(HttpStatus.PRECONDITION_REQUIRED, "precondition_required", "Send If-Match with the current ETag");
  }
  const match = /\.(0|[1-9][0-9]{0,9})"$/.exec(header.trim());
  const version = match ? Number(match[1]) : Number.NaN;
  if (!match || etagOf(version) !== header.trim()) {
    throw new ApiError(
      HttpStatus.PRECONDITION_FAILED,
      "precondition_failed",
      "If-Match must be this resource's ETag, exactly as the API sent it",
    );
  }
  return version;
}

function parsePriority(value: string): TicketPriority {
  const parsed = TicketPrioritySchema.safeParse(value);
  if (!parsed.success) throw ApiError.notFound("SLA policy");
  return parsed.data;
}

/**
 * Business calendar and per-priority SLA targets of the active workspace.
 * Everyone on the team can read them (SLA badges need them); only admins change them.
 */
@Controller({ path: "sla", version: "1" })
@RequirePermission("tickets:read")
export class SlaController {
  constructor(private readonly sla: SlaService) {}

  @Get("calendar")
  async calendar(
    @CurrentTenant() auth: TenantAuthContext,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SlaCalendarResponse> {
    const current = await this.sla.currentCalendar(auth.tenant.id);
    res.setHeader("ETag", slaCalendarEtag(current?.version ?? 0));
    return { calendar: current ? toSlaCalendar(current) : null };
  }

  /** Saves a new calendar version (201), or answers 200 with the current one when nothing changed. */
  @RequirePermission("sla:manage")
  @Put("calendar")
  async saveCalendar(
    @CurrentTenant() auth: TenantAuthContext,
    @Body(new ZodBodyPipe(SlaCalendarInputSchema)) body: SlaCalendarInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SlaCalendarResponse> {
    const expected = requireSlaVersion(req.header("if-match"), slaCalendarEtag);
    const saved = await this.sla.saveCalendar(auth, expected, body);
    res.setHeader("ETag", slaCalendarEtag(saved.doc.version));
    res.status(saved.created ? HttpStatus.CREATED : HttpStatus.OK);
    return { calendar: toSlaCalendar(saved.doc) };
  }

  @Get("policies")
  async policies(@CurrentTenant() auth: TenantAuthContext): Promise<SlaPolicyListResponse> {
    const rows = await this.sla.currentPolicies(auth.tenant.id);
    return { policies: rows.map((row) => ({ priority: row.priority, current: row.current ? toSlaPolicy(row.current) : null })) };
  }

  /** Saves a new policy version for one priority (201), or 200 with the current one when nothing changed. */
  @RequirePermission("sla:manage")
  @Put("policies/:priority")
  async savePolicy(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("priority") priorityParam: string,
    @Body(new ZodBodyPipe(SlaPolicyInputSchema)) body: SlaPolicyInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SlaPolicy> {
    const priority = parsePriority(priorityParam);
    const expected = requireSlaVersion(req.header("if-match"), (v) => slaPolicyEtag(priority, v));
    const saved = await this.sla.savePolicy(auth, priority, expected, body);
    res.setHeader("ETag", slaPolicyEtag(priority, saved.doc.version));
    res.status(saved.created ? HttpStatus.CREATED : HttpStatus.OK);
    return toSlaPolicy(saved.doc);
  }
}
