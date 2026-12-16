import { z } from "zod";

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  APP_VERSION: z.string().min(1).default("0.0.0"),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  WEB_ORIGIN: z.url().default("http://localhost:3000"),
  MONGODB_URI: z
    .string()
    .regex(/^mongodb(\+srv)?:\/\//, "must be a mongodb:// or mongodb+srv:// connection string"),
  REDIS_URL: z.string().regex(/^rediss?:\/\//, "must be a redis:// or rediss:// URL"),
  /** A session ends after this many minutes without a request. */
  SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(1440).default(480),
  /** A session ends this many hours after login, however active it is. */
  SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(720).default(168),
  /** Adds the `Secure` flag to the session cookie. Defaults to true in production. */
  COOKIE_SECURE: z.enum(["true", "false"]).optional(),
  /**
   * Shared secret of the simulated mail provider; signs `POST /api/v1/inbound/email`.
   * Unset (or empty) disables the webhook with 503 `inbound_disabled`.
   */
  INBOUND_WEBHOOK_SECRET: z
    .string()
    .min(32, "must be at least 32 characters (try: openssl rand -hex 32)")
    .optional()
    .or(z.literal("").transform(() => undefined)),
  /** Inbound mail goes to `<workspace slug>@<domain>`; replies to `<slug>+<reply token>@<domain>`. */
  INBOUND_EMAIL_DOMAIN: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "must be a domain name")
    .default("inbound.helpharbor.example"),
  /** Signed requests older or newer than this are refused, which limits replays. */
  INBOUND_SIGNATURE_TOLERANCE_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),
  /** Days after a ticket is solved during which staff may reopen it; after that it can only be closed. */
  TICKET_REOPEN_WINDOW_DAYS: z.coerce.number().int().min(0).max(90).default(7),
  /**
   * Seconds between SLA breach checks (a BullMQ job scheduler on REDIS_URL);
   * 0 turns the job off. Defaults to 60, and to 0 when NODE_ENV=test.
   */
  SLA_BREACH_CHECK_SECONDS: z.coerce.number().int().min(0).max(3600).optional(),
  /**
   * Realtime presence entries expire this many seconds after a socket's last
   * heartbeat; clients are told to send one every third of it.
   */
  REALTIME_PRESENCE_TTL_SECONDS: z.coerce.number().int().min(15).max(300).default(30),
  /**
   * Keeps presence in Redis and shares Socket.IO rooms between API instances
   * through the Redis adapter. Defaults to true, and to false when NODE_ENV=test
   * (presence then lives in memory of the one instance).
   */
  REALTIME_REDIS: z.enum(["true", "false"]).optional(),
  /**
   * Milliseconds between outbox relay polls, which publish committed domain
   * events to sockets; 0 turns the relay off. Defaults to 500, and to 0 when
   * NODE_ENV=test (tests run it by hand).
   */
  REALTIME_RELAY_INTERVAL_MS: z.coerce.number().int().min(0).max(60_000).optional(),
  /**
   * Where AI triage goes when no keyword rule decides: `mock` (deterministic,
   * no network, the default), `hosted` (an OpenAI-compatible API that needs
   * AI_API_KEY), `local` (an OpenAI-compatible server such as a local model
   * runner) or `off` (only rules; other tickets get `ai_disabled`).
   */
  AI_PROVIDER: z.enum(["mock", "hosted", "local", "off"]).default("mock"),
  /** Base URL of the OpenAI-compatible API, up to and including `/v1`. Required for hosted and local. */
  AI_BASE_URL: z.url().optional().or(z.literal("").transform(() => undefined)),
  AI_API_KEY: z.string().min(1).optional().or(z.literal("").transform(() => undefined)),
  /** Model name sent to the provider. Required for hosted and local. */
  AI_MODEL: z.string().trim().min(1).max(200).optional().or(z.literal("").transform(() => undefined)),
  /**
   * Embedding model for knowledge-base retrieval on the same OpenAI-compatible
   * API (`/embeddings`). Without it, hosted and local providers retrieve by
   * text only; `mock` always uses its deterministic hashing embedder.
   */
  AI_EMBEDDING_MODEL: z.string().trim().min(1).max(200).optional().or(z.literal("").transform(() => undefined)),
  /**
   * `local` ranks published chunks in the API (text terms + cosine similarity,
   * fused by reciprocal rank); `atlas` runs `$vectorSearch` and `$search` on
   * the Atlas Search indexes `db:indexes` creates. Both filter on workspace.
   */
  KB_RETRIEVAL: z.enum(["local", "atlas"]).default("local"),
  /** How often chunks without a current embedding are embedded; 0 turns the sweep off (the default under test). */
  KB_EMBED_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(3600).optional(),
  /**
   * How often the daily SLA rollups are (re)computed; 0 turns the job off.
   * Defaults to 900, and to 0 when NODE_ENV=test.
   */
  REPORT_ROLLUP_INTERVAL_SECONDS: z.coerce.number().int().min(0).max(86_400).optional(),
  /** Complete local days the rollup job recomputes on each run, so late events still reach the rollups. */
  REPORT_ROLLUP_LOOKBACK_DAYS: z.coerce.number().int().min(1).max(92).default(7),
  /** A provider call taking longer is abandoned and the suggestion fails with `timeout`. */
  AI_TIMEOUT_MS: z.coerce.number().int().min(500).max(120_000).default(15_000),
  /**
   * `bullmq` runs triage jobs from a queue on REDIS_URL; `inline` runs them
   * inside the request. Defaults to bullmq, and to inline when NODE_ENV=test.
   */
  AI_TRIAGE_QUEUE: z.enum(["bullmq", "inline"]).optional(),
  /**
   * Attempts a background job gets before it is dead-lettered. Model outages,
   * timeouts and malformed model answers are retried; on the last attempt the
   * suggestion is stored as failed so agents fall back to manual triage.
   */
  JOB_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** Delay before the second attempt; each further attempt waits twice as long. */
  JOB_BACKOFF_MS: z.coerce.number().int().min(100).max(600_000).default(5_000),
  /**
   * Proxy hops in front of the API whose `X-Forwarded-For` entries are trusted
   * for the client address used by per-address rate limits. 0 (the default)
   * uses the socket address; behind the Next.js proxy alone use 1.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /**
   * Where rate-limit counters live: `redis` (shared by every API instance, on
   * REDIS_URL) or `memory` (one process). Defaults to redis, and to memory
   * when NODE_ENV=test. If Redis is unreachable requests are let through and
   * a warning is logged.
   */
  RATE_LIMIT_STORE: z.enum(["redis", "memory"]).optional(),
  /** Sign-in attempts per client address per minute; 0 turns the limit off. Defaults to 30, and to 0 when NODE_ENV=test. */
  RATE_LIMIT_LOGIN_PER_MINUTE: z.coerce.number().int().min(0).max(10_000).optional(),
  /** Failed sign-ins per email address per 15 minutes before further attempts are refused; 0 turns it off. Defaults to 10, and to 0 when NODE_ENV=test. */
  RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT: z.coerce.number().int().min(0).max(1000).optional(),
  /** Writes (non-GET requests) per signed-in user per minute; 0 turns it off. Defaults to 300, and to 0 when NODE_ENV=test. */
  RATE_LIMIT_WRITES_PER_MINUTE: z.coerce.number().int().min(0).max(100_000).optional(),
  /** Inbound email webhook calls per client address per minute; 0 turns it off. Defaults to 600, and to 0 when NODE_ENV=test. */
  RATE_LIMIT_INBOUND_PER_MINUTE: z.coerce.number().int().min(0).max(100_000).optional(),
  /** AI requests (triage, reply drafts) per workspace per minute; 0 turns it off. Defaults to 30, and to 0 when NODE_ENV=test. */
  AI_REQUESTS_PER_MINUTE: z.coerce.number().int().min(0).max(10_000).optional(),
  /** AI requests per workspace per UTC day; 0 means no daily budget. Defaults to 2000, and to 0 when NODE_ENV=test. */
  AI_DAILY_REQUEST_BUDGET: z.coerce.number().int().min(0).max(10_000_000).optional(),
  /** Consecutive model outages or timeouts that open the AI circuit breaker; 0 turns the breaker off. */
  AI_BREAKER_FAILURES: z.coerce.number().int().min(0).max(100).default(5),
  /** While open, the breaker refuses model calls for this long, then lets one trial call through. */
  AI_BREAKER_COOLDOWN_MS: z.coerce.number().int().min(1000).max(600_000).default(30_000),
  /** `json` writes one redacted JSON object per log line. Defaults to json in production, text otherwise. */
  LOG_FORMAT: z.enum(["json", "text"]).optional(),
}).superRefine((env, ctx) => {
  if (env.AI_PROVIDER === "hosted" || env.AI_PROVIDER === "local") {
    if (!env.AI_BASE_URL) ctx.addIssue({ code: "custom", path: ["AI_BASE_URL"], message: `required when AI_PROVIDER=${env.AI_PROVIDER}` });
    if (!env.AI_MODEL) ctx.addIssue({ code: "custom", path: ["AI_MODEL"], message: `required when AI_PROVIDER=${env.AI_PROVIDER}` });
  }
  if (env.AI_PROVIDER === "hosted" && !env.AI_API_KEY) {
    ctx.addIssue({ code: "custom", path: ["AI_API_KEY"], message: "required when AI_PROVIDER=hosted" });
  }
});

type ParsedEnv = z.infer<typeof EnvSchema>;

export type AppConfig = Readonly<
  Omit<ParsedEnv, "COOKIE_SECURE" | "SLA_BREACH_CHECK_SECONDS" | "REALTIME_REDIS" | "REALTIME_RELAY_INTERVAL_MS" | "AI_TRIAGE_QUEUE" | "LOG_FORMAT" | "KB_EMBED_INTERVAL_SECONDS" | "REPORT_ROLLUP_INTERVAL_SECONDS" | "RATE_LIMIT_STORE" | "RATE_LIMIT_LOGIN_PER_MINUTE" | "RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT" | "RATE_LIMIT_WRITES_PER_MINUTE" | "RATE_LIMIT_INBOUND_PER_MINUTE" | "AI_REQUESTS_PER_MINUTE" | "AI_DAILY_REQUEST_BUDGET"> & {
    RATE_LIMIT_STORE: "redis" | "memory";
    RATE_LIMIT_LOGIN_PER_MINUTE: number;
    RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT: number;
    RATE_LIMIT_WRITES_PER_MINUTE: number;
    RATE_LIMIT_INBOUND_PER_MINUTE: number;
    AI_REQUESTS_PER_MINUTE: number;
    AI_DAILY_REQUEST_BUDGET: number;

    KB_EMBED_INTERVAL_SECONDS: number;
    REPORT_ROLLUP_INTERVAL_SECONDS: number;
    LOG_FORMAT: "json" | "text";
    AI_TRIAGE_QUEUE: "bullmq" | "inline";
    COOKIE_SECURE: boolean;
    SLA_BREACH_CHECK_SECONDS: number;
    REALTIME_REDIS: boolean;
    REALTIME_RELAY_INTERVAL_MS: number;
  }
>;

export const APP_CONFIG = Symbol("APP_CONFIG");

export class ConfigValidationError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`Invalid API configuration:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "ConfigValidationError";
  }
}

/**
 * Validates raw environment variables once at startup so the API fails fast
 * with every problem listed, instead of crashing later on first use.
 */
export function loadConfig(raw: Record<string, string | undefined>): AppConfig {
  const result = EnvSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigValidationError(
      result.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    );
  }
  const { COOKIE_SECURE, SLA_BREACH_CHECK_SECONDS, REALTIME_REDIS, REALTIME_RELAY_INTERVAL_MS, AI_TRIAGE_QUEUE, LOG_FORMAT, KB_EMBED_INTERVAL_SECONDS, REPORT_ROLLUP_INTERVAL_SECONDS, RATE_LIMIT_STORE, RATE_LIMIT_LOGIN_PER_MINUTE, RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT, RATE_LIMIT_WRITES_PER_MINUTE, RATE_LIMIT_INBOUND_PER_MINUTE, AI_REQUESTS_PER_MINUTE, AI_DAILY_REQUEST_BUDGET, ...rest } =
    result.data;
  const testing = rest.NODE_ENV === "test";
  return Object.freeze({
    ...rest,
    RATE_LIMIT_STORE: RATE_LIMIT_STORE ?? (rest.NODE_ENV === "test" ? "memory" : "redis"),
    RATE_LIMIT_LOGIN_PER_MINUTE: RATE_LIMIT_LOGIN_PER_MINUTE ?? (testing ? 0 : 30),
    RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT: RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT ?? (testing ? 0 : 10),
    RATE_LIMIT_WRITES_PER_MINUTE: RATE_LIMIT_WRITES_PER_MINUTE ?? (testing ? 0 : 300),
    RATE_LIMIT_INBOUND_PER_MINUTE: RATE_LIMIT_INBOUND_PER_MINUTE ?? (testing ? 0 : 600),
    AI_REQUESTS_PER_MINUTE: AI_REQUESTS_PER_MINUTE ?? (testing ? 0 : 30),
    AI_DAILY_REQUEST_BUDGET: AI_DAILY_REQUEST_BUDGET ?? (testing ? 0 : 2000),
    LOG_FORMAT: LOG_FORMAT ?? (rest.NODE_ENV === "production" ? "json" : "text"),
    AI_TRIAGE_QUEUE: AI_TRIAGE_QUEUE ?? (rest.NODE_ENV === "test" ? "inline" : "bullmq"),
    REALTIME_RELAY_INTERVAL_MS: REALTIME_RELAY_INTERVAL_MS ?? (rest.NODE_ENV === "test" ? 0 : 500),
    REALTIME_REDIS: REALTIME_REDIS === undefined ? rest.NODE_ENV !== "test" : REALTIME_REDIS === "true",
    KB_EMBED_INTERVAL_SECONDS: KB_EMBED_INTERVAL_SECONDS ?? (rest.NODE_ENV === "test" ? 0 : 30),
    REPORT_ROLLUP_INTERVAL_SECONDS: REPORT_ROLLUP_INTERVAL_SECONDS ?? (rest.NODE_ENV === "test" ? 0 : 900),
    SLA_BREACH_CHECK_SECONDS: SLA_BREACH_CHECK_SECONDS ?? (rest.NODE_ENV === "test" ? 0 : 60),
    COOKIE_SECURE: COOKIE_SECURE === undefined ? rest.NODE_ENV === "production" : COOKIE_SECURE === "true",
  });
}
