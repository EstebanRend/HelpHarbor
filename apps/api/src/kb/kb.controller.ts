import { Body, Controller, Get, HttpStatus, Logger, Param, Post, Put, Query, Req, Res } from "@nestjs/common";
import {
  KbArticleInputSchema,
  KbArticleListQuerySchema,
  KbReturnInputSchema,
  type KbArticleDetail,
  type KbArticleInput,
  type KbArticleListQuery,
  type KbArticleListResponse,
  type KbArticleVersion,
  type KbReturnInput,
  type KbVersionListResponse,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import { ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { CurrentTenant, RequirePermission } from "../auth/decorators";
import { ApiError } from "../http/api-error";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { ZodQueryPipe } from "../http/zod-query.pipe";
import { parseIfMatch } from "../tickets/presenters";
import { requireVersion } from "../tickets/ticket-commands.service";
import { KbEmbedder } from "./kb-embedder";
import { KbService, type KbWriteResult } from "./kb.service";

/** Malformed ids answer like ids of other workspaces: 404. */
function parseId(id: string): ObjectId {
  if (!/^[a-f0-9]{24}$/.test(id)) throw ApiError.notFound("Article");
  return new ObjectId(id);
}

function expectedVersion(req: Request, id: string): number {
  return requireVersion(parseIfMatch(req.header("if-match"), id));
}

function reply(res: Response, result: KbWriteResult): KbArticleDetail {
  res.setHeader("ETag", result.etag);
  return result.article;
}

/**
 * Knowledge-base articles of the active workspace. Every staff member reads
 * published articles; `kb:draft` writes and submits drafts and sees them;
 * `kb:publish` reviews.
 */
@Controller({ path: "kb/articles", version: "1" })
@RequirePermission("tickets:read")
export class KbController {
  private readonly logger = new Logger("KbController");

  constructor(
    private readonly kb: KbService,
    private readonly embedder: KbEmbedder,
  ) {}

  @Get()
  list(
    @CurrentTenant() auth: TenantAuthContext,
    @Query(new ZodQueryPipe(KbArticleListQuerySchema)) query: KbArticleListQuery,
  ): Promise<KbArticleListResponse> {
    return this.kb.list(auth, query);
  }

  @Get(":id")
  async detail(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    const { article, etag } = await this.kb.detail(auth, parseId(id));
    res.setHeader("ETag", etag);
    return article;
  }

  @RequirePermission("kb:draft")
  @Get(":id/versions")
  history(@CurrentTenant() auth: TenantAuthContext, @Param("id") id: string): Promise<KbVersionListResponse> {
    return this.kb.history(auth, parseId(id));
  }

  @RequirePermission("kb:draft")
  @Get(":id/versions/:number")
  version(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Param("number") number: string,
  ): Promise<KbArticleVersion> {
    if (!/^[1-9][0-9]{0,8}$/.test(number)) throw ApiError.notFound("Article version");
    return this.kb.version(auth, parseId(id), Number(number));
  }

  @RequirePermission("kb:draft")
  @Post()
  async create(
    @CurrentTenant() auth: TenantAuthContext,
    @Body(new ZodBodyPipe(KbArticleInputSchema)) body: KbArticleInput,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    res.status(HttpStatus.CREATED);
    return reply(res, await this.kb.create(auth, body));
  }

  /** Saves the newest version's text (a published article gets a new draft version); needs `If-Match`. */
  @RequirePermission("kb:draft")
  @Put(":id/draft")
  async saveDraft(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Body(new ZodBodyPipe(KbArticleInputSchema)) body: KbArticleInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    const articleId = parseId(id);
    return reply(res, await this.kb.saveDraft(auth, articleId, expectedVersion(req, id), body));
  }

  @RequirePermission("kb:draft")
  @Post(":id/submit")
  async submit(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    const articleId = parseId(id);
    res.status(HttpStatus.OK);
    return reply(res, await this.kb.submit(auth, articleId, expectedVersion(req, id)));
  }

  @RequirePermission("kb:publish")
  @Post(":id/return")
  async returnToDraft(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Body(new ZodBodyPipe(KbReturnInputSchema)) body: KbReturnInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    const articleId = parseId(id);
    res.status(HttpStatus.OK);
    return reply(res, await this.kb.returnToDraft(auth, articleId, expectedVersion(req, id), body.note));
  }

  @RequirePermission("kb:publish")
  @Post(":id/publish")
  async publish(
    @CurrentTenant() auth: TenantAuthContext,
    @Param("id") id: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<KbArticleDetail> {
    const articleId = parseId(id);
    res.status(HttpStatus.OK);
    const result = await this.kb.publish(auth, articleId, expectedVersion(req, id));
    if (result.changed) {
      // Embed the new chunks now so drafts can use them at once; a failure only delays that until the next sweep.
      try {
        await this.embedder.embedPending({ tenantId: auth.tenant.id, articleId });
      } catch (error) {
        this.logger.warn(`embedding article ${id} after publishing failed: ${error instanceof Error ? error.name : "unknown"}`);
      }
    }
    return reply(res, result);
  }
}
