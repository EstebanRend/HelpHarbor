import { type CanActivate, type ExecutionContext, Inject, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request, Response } from "express";
import { RATE_LIMIT_POLICY, type RateLimitPolicy } from "../auth/decorators";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { type LimitRule, msUntilUtcMidnight, RateLimiter } from "./rate-limiter";

const MINUTE = 60_000;
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const RATE_LIMIT_CLOCK = Symbol("RATE_LIMIT_CLOCK");

/** The client address Express derived under `TRUST_PROXY_HOPS`. */
function clientAddress(request: Request): string {
  return request.ip ?? request.socket.remoteAddress ?? "unknown";
}

/**
 * Last global guard, so it sees the session and workspace the others
 * attached and refused requests never count against a workspace's budget.
 *
 * - every write (non-GET) by a signed-in user: `RATE_LIMIT_WRITES_PER_MINUTE` per user;
 * - `@RateLimit("login")`: `RATE_LIMIT_LOGIN_PER_MINUTE` per client address;
 * - `@RateLimit("inbound")`: `RATE_LIMIT_INBOUND_PER_MINUTE` per client address;
 * - `@RateLimit("ai")`: `AI_REQUESTS_PER_MINUTE` and `AI_DAILY_REQUEST_BUDGET`
 *   (UTC day) per workspace, refused with `rate_limited` / `ai_budget_exhausted`.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(RATE_LIMIT_CLOCK) private readonly now: () => Date,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== "http") return true;
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    const policy = this.reflector.getAllAndOverride<RateLimitPolicy | undefined>(RATE_LIMIT_POLICY, [context.getHandler(), context.getClass()]);
    await this.limiter.consume(this.rules(request, policy), response);
    return true;
  }

  private rules(request: Request, policy: RateLimitPolicy | undefined): LimitRule[] {
    const rules: LimitRule[] = [];
    const tooMany = "Too many requests; wait a moment and try again";
    const user = request.auth?.user;
    if (user && !READ_METHODS.has(request.method)) {
      rules.push({ key: `writes:${user._id.toHexString()}`, limit: this.config.RATE_LIMIT_WRITES_PER_MINUTE, windowMs: MINUTE, code: "rate_limited", message: tooMany });
    }
    switch (policy) {
      case "login":
        rules.push({ key: `login-ip:${clientAddress(request)}`, limit: this.config.RATE_LIMIT_LOGIN_PER_MINUTE, windowMs: MINUTE, code: "rate_limited", message: "Too many sign-in attempts; wait a minute and try again" });
        break;
      case "inbound":
        rules.push({ key: `inbound-ip:${clientAddress(request)}`, limit: this.config.RATE_LIMIT_INBOUND_PER_MINUTE, windowMs: MINUTE, code: "rate_limited", message: tooMany });
        break;
      case "ai": {
        const tenant = request.auth?.tenant;
        if (!tenant) throw new Error('@RateLimit("ai") needs an active workspace');
        const id = tenant.id.toHexString();
        const now = this.now();
        rules.push(
          { key: `ai-minute:${id}`, limit: this.config.AI_REQUESTS_PER_MINUTE, windowMs: MINUTE, code: "rate_limited", message: "This workspace is sending AI requests too quickly; try again in a moment" },
          {
            key: `ai-day:${id}:${now.toISOString().slice(0, 10)}`,
            limit: this.config.AI_DAILY_REQUEST_BUDGET,
            windowMs: msUntilUtcMidnight(now),
            code: "ai_budget_exhausted",
            message: "This workspace has used today's AI budget; AI suggestions return after midnight UTC",
          },
        );
        break;
      }
      case undefined:
        break;
    }
    return rules;
  }
}
