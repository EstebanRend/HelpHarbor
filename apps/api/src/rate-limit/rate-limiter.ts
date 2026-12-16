import { HttpStatus, Inject, Injectable, Logger, type OnApplicationShutdown } from "@nestjs/common";
import type { Response } from "express";
import { ApiError } from "../http/api-error";
import type { RateLimitStore, WindowCount } from "./rate-limit.store";

export const RATE_LIMIT_STORE = Symbol("RATE_LIMIT_STORE");

export interface LimitRule {
  /** Counter key; callers hash anything personal (emails) before it gets here. */
  key: string;
  /** Hits allowed per window; 0 means no limit (nothing is counted). */
  limit: number;
  windowMs: number;
  /** Error code when the limit is reached. */
  code: string;
  message: string;
}

/**
 * Counts hits against fixed windows and refuses with 429 once a limit is
 * passed, setting `Retry-After`. If the store fails (Redis down) the request
 * is let through and a warning logged: rate limits protect capacity and cost,
 * not data, and an outage of the counter store must not take the API down.
 */
@Injectable()
export class RateLimiter implements OnApplicationShutdown {
  private readonly logger = new Logger("RateLimit");

  constructor(@Inject(RATE_LIMIT_STORE) private readonly store: RateLimitStore) {}

  /** Counts one hit for each rule in order and throws at the first rule over its limit. */
  async consume(rules: readonly LimitRule[], response?: Response): Promise<void> {
    for (const rule of rules) {
      if (rule.limit <= 0) continue;
      const window = await this.safely(() => this.store.hit(rule.key, rule.windowMs));
      if (window && window.count > rule.limit) throw this.refuse(rule, window, response);
    }
  }

  /** Throws if the rule's window is already full, without counting a hit. */
  async check(rule: LimitRule, response?: Response): Promise<void> {
    if (rule.limit <= 0) return;
    const window = await this.safely(() => this.store.peek(rule.key));
    if (window && window.count >= rule.limit) throw this.refuse(rule, window, response);
  }

  /** Counts one hit without refusing, e.g. a failed sign-in after the fact. */
  async record(rule: LimitRule): Promise<void> {
    if (rule.limit <= 0) return;
    await this.safely(() => this.store.hit(rule.key, rule.windowMs));
  }

  async onApplicationShutdown(): Promise<void> {
    await this.store.close();
  }

  private refuse(rule: LimitRule, window: WindowCount, response?: Response): ApiError {
    const retryAfterSeconds = Math.max(1, Math.ceil(window.resetMs / 1000));
    response?.setHeader("Retry-After", String(retryAfterSeconds));
    this.logger.warn({ msg: "rate limit reached", event: "rate_limit.refused", code: rule.code, policy: rule.key.split(":")[0], retryAfterSeconds });
    return new ApiError(HttpStatus.TOO_MANY_REQUESTS, rule.code, rule.message, undefined, { retryAfterSeconds });
  }

  private async safely<T>(fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      this.logger.warn({ msg: "rate limit store unavailable; request allowed", event: "rate_limit.store_error", errorName: error instanceof Error ? error.name : typeof error });
      return null;
    }
  }
}

/** Milliseconds from `now` to the next UTC midnight, the end of a daily budget window. */
export function msUntilUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return next - now.getTime();
}
