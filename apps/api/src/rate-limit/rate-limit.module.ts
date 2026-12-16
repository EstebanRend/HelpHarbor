import { Module } from "@nestjs/common";
import Redis from "ioredis";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { redisConnectionOptions } from "../sla/sla-breach.job";
import { MemoryRateLimitStore, type RateLimitStore, RedisRateLimitStore } from "./rate-limit.store";
import { RATE_LIMIT_CLOCK } from "./rate-limit.guard";
import { RATE_LIMIT_STORE, RateLimiter } from "./rate-limiter";

export function createRateLimitStore(config: AppConfig, clock: () => Date): RateLimitStore {
  if (config.RATE_LIMIT_STORE === "memory") return new MemoryRateLimitStore(() => clock().getTime());
  // Fail fast instead of queueing commands while Redis is down; the limiter then lets requests through.
  const redis = new Redis({ ...redisConnectionOptions(config.REDIS_URL), maxRetriesPerRequest: 1, enableOfflineQueue: false, lazyConnect: false });
  redis.on("error", () => undefined);
  return new RedisRateLimitStore(redis);
}

@Module({
  providers: [
    { provide: RATE_LIMIT_STORE, inject: [APP_CONFIG, RATE_LIMIT_CLOCK], useFactory: createRateLimitStore },
    { provide: RATE_LIMIT_CLOCK, useValue: () => new Date() },
    RateLimiter,
  ],
  exports: [RateLimiter, RATE_LIMIT_CLOCK],
})
export class RateLimitModule {}
