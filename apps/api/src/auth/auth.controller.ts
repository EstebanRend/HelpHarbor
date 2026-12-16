import { createHash } from "node:crypto";
import { Body, Controller, Get, HttpCode, HttpStatus, Inject, Post, Req, Res } from "@nestjs/common";
import {
  LoginRequestSchema,
  SESSION_COOKIE_NAME,
  SwitchTenantRequestSchema,
  type LoginRequest,
  type SessionResponse,
  type SwitchTenantRequest,
} from "@helpharbor/contracts";
import type { Request, Response } from "express";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { ApiError } from "../http/api-error";
import { readCookie } from "../http/cookies";
import { ZodBodyPipe } from "../http/zod-body.pipe";
import { type LimitRule, RateLimiter } from "../rate-limit/rate-limiter";
import type { AuthContext } from "./auth-context";
import { AuthService } from "./auth.service";
import { CurrentAuth, Public, RateLimit, SkipTenant } from "./decorators";
import { clearSessionCookie, setSessionCookie } from "./session-cookie";
import { SessionsRepository } from "./sessions.repository";

@Controller({ path: "auth", version: "1" })
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionsRepository,
    private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  /**
   * Failed sign-ins per account (email hashed, so the counter key holds no
   * address). Once the window is full every attempt is refused before the
   * password is checked, so guessing stops even from many addresses; the
   * owner can sign in again when the window ends.
   */
  private loginFailures(email: string): LimitRule {
    const digest = createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 32);
    return {
      key: `login-fail:${digest}`,
      limit: this.config.RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT,
      windowMs: 15 * 60_000,
      code: "login_throttled",
      message: "Too many failed sign-ins for this account; wait a few minutes and try again",
    };
  }

  @Public()
  @RateLimit("login")
  @Post("login")
  @HttpCode(HttpStatus.OK)
  async login(
    @Body(new ZodBodyPipe(LoginRequestSchema)) body: LoginRequest,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ): Promise<SessionResponse> {
    const failures = this.loginFailures(body.email);
    await this.limiter.check(failures, res);
    let result: Awaited<ReturnType<AuthService["login"]>>;
    try {
      result = await this.auth.login(body);
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_credentials") await this.limiter.record(failures);
      throw error;
    }
    const { token, response } = result;
    // Never reuse a session the browser already had (session fixation).
    const previous = readCookie(req.headers.cookie, SESSION_COOKIE_NAME);
    if (previous) await this.sessions.deleteByToken(previous);
    setSessionCookie(res, this.config, token);
    res.setHeader("Cache-Control", "no-store");
    return response;
  }

  @SkipTenant()
  @Get("session")
  session(@CurrentAuth() auth: AuthContext, @Res({ passthrough: true }) res: Response): Promise<SessionResponse> {
    res.setHeader("Cache-Control", "no-store");
    return this.auth.describe(auth);
  }

  @SkipTenant()
  @Post("switch-tenant")
  @HttpCode(HttpStatus.OK)
  switchTenant(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodBodyPipe(SwitchTenantRequestSchema)) body: SwitchTenantRequest,
  ): Promise<SessionResponse> {
    return this.auth.switchTenant(auth, body.tenantSlug);
  }

  @SkipTenant()
  @Post("logout")
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@CurrentAuth() auth: AuthContext, @Res({ passthrough: true }) res: Response): Promise<void> {
    await this.auth.logout(auth);
    clearSessionCookie(res, this.config);
  }
}
