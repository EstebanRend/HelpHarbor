import { ConfigValidationError, loadConfig } from "./env";

const valid = {
  MONGODB_URI: "mongodb://localhost:27017/helpharbor?directConnection=true",
  REDIS_URL: "redis://localhost:6379",
};

describe("loadConfig", () => {
  it("applies defaults for optional settings", () => {
    const config = loadConfig(valid);
    expect(config).toMatchObject({
      NODE_ENV: "development",
      API_PORT: 4000,
      WEB_ORIGIN: "http://localhost:3000",
      APP_VERSION: "0.0.0",
      SESSION_IDLE_MINUTES: 480,
      SESSION_ABSOLUTE_HOURS: 168,
      COOKIE_SECURE: false,
    });
  });

  it("runs the SLA breach check every 60 s, except under test, unless set", () => {
    expect(loadConfig(valid)).toMatchObject({ RATE_LIMIT_STORE: "redis", RATE_LIMIT_LOGIN_PER_MINUTE: 30, RATE_LIMIT_LOGIN_FAILURES_PER_ACCOUNT: 10, AI_DAILY_REQUEST_BUDGET: 2000, TRUST_PROXY_HOPS: 0 });
    expect(loadConfig({ ...valid, NODE_ENV: "test" })).toMatchObject({ RATE_LIMIT_STORE: "memory", RATE_LIMIT_LOGIN_PER_MINUTE: 0, RATE_LIMIT_WRITES_PER_MINUTE: 0, AI_REQUESTS_PER_MINUTE: 0 });
    expect(() => loadConfig({ ...valid, TRUST_PROXY_HOPS: "6" })).toThrow(ConfigValidationError);
    expect(loadConfig(valid).SLA_BREACH_CHECK_SECONDS).toBe(60);
    expect(loadConfig({ ...valid, NODE_ENV: "test" }).SLA_BREACH_CHECK_SECONDS).toBe(0);
    expect(loadConfig({ ...valid, NODE_ENV: "test", SLA_BREACH_CHECK_SECONDS: "5" }).SLA_BREACH_CHECK_SECONDS).toBe(5);
    expect(() => loadConfig({ ...valid, SLA_BREACH_CHECK_SECONDS: "-1" })).toThrow(ConfigValidationError);
  });

  it("keeps realtime presence in Redis except under test, with a bounded TTL", () => {
    expect(loadConfig(valid).REALTIME_REDIS).toBe(true);
    expect(loadConfig(valid).REALTIME_PRESENCE_TTL_SECONDS).toBe(30);
    expect(loadConfig({ ...valid, NODE_ENV: "test" }).REALTIME_REDIS).toBe(false);
    expect(loadConfig({ ...valid, NODE_ENV: "test", REALTIME_REDIS: "true" }).REALTIME_REDIS).toBe(true);
    expect(loadConfig({ ...valid, REALTIME_REDIS: "false" }).REALTIME_REDIS).toBe(false);
    expect(() => loadConfig({ ...valid, REALTIME_REDIS: "yes" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, REALTIME_PRESENCE_TTL_SECONDS: "5" })).toThrow(ConfigValidationError);
  });

  it("coerces the port from a string", () => {
    expect(loadConfig({ ...valid, API_PORT: "4100" }).API_PORT).toBe(4100);
  });

  it("returns a frozen object", () => {
    expect(Object.isFrozen(loadConfig(valid))).toBe(true);
  });

  it("lists every invalid or missing variable", () => {
    try {
      loadConfig({ API_PORT: "99999", REDIS_URL: "localhost:6379" });
      throw new Error("expected loadConfig to throw");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigValidationError);
      const issues = (error as ConfigValidationError).issues.join("\n");
      expect(issues).toContain("API_PORT");
      expect(issues).toContain("MONGODB_URI");
      expect(issues).toContain("REDIS_URL");
    }
  });

  it("accepts a mongodb+srv URI for managed clusters", () => {
    const uri = "mongodb+srv://cluster0.example.net/helpharbor";
    expect(loadConfig({ ...valid, MONGODB_URI: uri }).MONGODB_URI).toBe(uri);
  });

  it("marks the session cookie Secure in production unless overridden", () => {
    expect(loadConfig({ ...valid, NODE_ENV: "production" }).COOKIE_SECURE).toBe(true);
    expect(loadConfig({ ...valid, NODE_ENV: "production", COOKIE_SECURE: "false" }).COOKIE_SECURE).toBe(false);
    expect(loadConfig({ ...valid, COOKIE_SECURE: "true" }).COOKIE_SECURE).toBe(true);
  });

  it("rejects ambiguous cookie flags and too-short session lifetimes", () => {
    expect(() => loadConfig({ ...valid, COOKIE_SECURE: "yes" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, SESSION_IDLE_MINUTES: "1" })).toThrow(ConfigValidationError);
  });

  it("leaves the inbound webhook disabled unless a long enough secret is set", () => {
    expect(loadConfig(valid).INBOUND_WEBHOOK_SECRET).toBeUndefined();
    expect(loadConfig({ ...valid, INBOUND_WEBHOOK_SECRET: "" }).INBOUND_WEBHOOK_SECRET).toBeUndefined();
    expect(() => loadConfig({ ...valid, INBOUND_WEBHOOK_SECRET: "short" })).toThrow(/at least 32 characters/);
    const secret = "a".repeat(32);
    expect(loadConfig({ ...valid, INBOUND_WEBHOOK_SECRET: secret }).INBOUND_WEBHOOK_SECRET).toBe(secret);
  });

  it("normalizes the inbound domain and bounds the signature tolerance", () => {
    const config = loadConfig({ ...valid, INBOUND_EMAIL_DOMAIN: " Mail.Example.TEST " });
    expect(config.INBOUND_EMAIL_DOMAIN).toBe("mail.example.test");
    expect(config.INBOUND_SIGNATURE_TOLERANCE_SECONDS).toBe(300);
    expect(() => loadConfig({ ...valid, INBOUND_EMAIL_DOMAIN: "localhost" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, INBOUND_SIGNATURE_TOLERANCE_SECONDS: "5" })).toThrow(ConfigValidationError);
  });

  it("uses the mock AI provider by default and runs triage inline only under test", () => {
    const base = { MONGODB_URI: "mongodb://localhost:27017/helpharbor", REDIS_URL: "redis://localhost:6379" };
    expect(loadConfig(base)).toMatchObject({ AI_PROVIDER: "mock", AI_TRIAGE_QUEUE: "bullmq", AI_TIMEOUT_MS: 15_000 });
    expect(loadConfig({ ...base, NODE_ENV: "test" }).AI_TRIAGE_QUEUE).toBe("inline");
  });

  it("requires a URL and model for hosted and local providers, and a key for hosted", () => {
    const base = { MONGODB_URI: "mongodb://localhost:27017/helpharbor", REDIS_URL: "redis://localhost:6379" };
    expect(() => loadConfig({ ...base, AI_PROVIDER: "hosted", AI_BASE_URL: "https://ai.example/v1", AI_MODEL: "m" })).toThrow(/AI_API_KEY/);
    expect(() => loadConfig({ ...base, AI_PROVIDER: "local" })).toThrow(/AI_BASE_URL[\s\S]*AI_MODEL/);
    expect(loadConfig({ ...base, AI_PROVIDER: "local", AI_BASE_URL: "http://127.0.0.1:11434/v1", AI_MODEL: "m", AI_API_KEY: "" })).toMatchObject({
      AI_PROVIDER: "local",
      AI_API_KEY: undefined,
    });
  });

  it("defaults job retries and the log format, and bounds them", () => {
    const config = loadConfig(valid);
    expect([config.JOB_MAX_ATTEMPTS, config.JOB_BACKOFF_MS, config.LOG_FORMAT]).toEqual([3, 5000, "text"]);
    expect(loadConfig({ ...valid, NODE_ENV: "production" }).LOG_FORMAT).toBe("json");
    expect(loadConfig({ ...valid, NODE_ENV: "production", LOG_FORMAT: "text" }).LOG_FORMAT).toBe("text");
    expect(() => loadConfig({ ...valid, JOB_MAX_ATTEMPTS: "0" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, JOB_MAX_ATTEMPTS: "11" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, JOB_BACKOFF_MS: "50" })).toThrow(ConfigValidationError);
    expect(() => loadConfig({ ...valid, LOG_FORMAT: "xml" })).toThrow(ConfigValidationError);
  });
});
