import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, Req, Res } from "@nestjs/common";
import {
  MacroInputSchema,
  type Macro,
  type MacroInput,
  type MacroListResponse,
  type MacroRender,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { parseIfMatch } from "../tickets/presenters";
import { requireVersion } from "../tickets/ticket-commands.service";
import { macroEtag, MacrosService, toMacro } from "./macros.service";

/** Malformed ids answer like ids of other workspaces: 404. */
function parseId(id: string, what: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound(what);
  return new ObjectId(id);
}

/** Shared reply templates of the active workspace. */
@Controller({ path: "macros", version: "1" })
@RequirePermission("tickets:read")
export class MacrosController {
  constructor(private readonly macros: MacrosService) {}

  @Get()
  async list(@CurrentTenant() auth: TenantAuthContext): Promise<MacroListResponse> {
    return { macros: (await this.macros.list(auth.tenant.id)).map(toMacro) };
  }

  @Get(":id")
  async detail(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Macro> {
    const macro = await this.macros.get(auth.tenant.id, parseId(id, "Macro"));
    res.setHeader("ETag", macroEtag(macro));
    return toMacro(macro);
  }

  @RequirePermission("macros:manage")
  @Post()
  async create(
    @CurrentTenant() auth: TenantAuthContext,
    @Body(new ZodBodyPipe(MacroInputSchema)) body: MacroInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Macro> {
    const macro = await this.macros.create(auth, body);
    res.setHeader("ETag", macroEtag(macro));
    res.status(HttpStatus.CREATED);
    return toMacro(macro);
  }

  /** Replaces name, text, kind and status; needs `If-Match` with the macro's `ETag`. */
  @RequirePermission("macros:manage")
  @Put(":id")
  async replace(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Body(new ZodBodyPipe(MacroInputSchema)) body: MacroInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<Macro> {
    const macroId = parseId(id, "Macro");
    const version = requireVersion(parseIfMatch(req.header("if-match"), id));
    const macro = await this.macros.replace(auth, macroId, version, body);
    res.setHeader("ETag", macroEtag(macro));
    return toMacro(macro);
  }

  /** Messages already sent from the macro keep their text; only the template goes. */
  @RequirePermission("macros:manage")
  @Delete(":id")
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@CurrentTenant() auth: TenantAuthContext, @Param("id") id: string, @Req() req: Request): Promise<void> {
    const macroId = parseId(id, "Macro");
    await this.macros.remove(auth, macroId, requireVersion(parseIfMatch(req.header("if-match"), id)));
  }
}

/** Renders a macro for one ticket, ready for the agent to review in the composer. */
@Controller({ path: "tickets", version: "1" })
@RequirePermission("tickets:reply")
export class TicketMacrosController {
  constructor(private readonly macros: MacrosService) {}

  @Get(":id/macros/:macroId/render")
  async render(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Param("macroId") macroId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<MacroRender> {
    // Customer data inside: never cache it anywhere but the agent's own browser memory.
    res.setHeader("Cache-Control", "no-store");
    return this.macros.render(auth, parseId(id, "Ticket"), parseId(macroId, "Macro"));
  }
}
