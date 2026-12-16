import { ConsoleLogger, type LogLevel, type LoggerService } from "@nestjs/common";
import { maskPii } from "@helpharbor/contracts";
import { currentLogContext } from "./request-context";

/**
 * Fields whose values are never logged: message bodies, credentials and
 * anything a customer typed. Matched case-insensitively against the key.
 */
const REDACTED_KEYS = /^(body|bodyText|bodyHtml|text|html|subject|input|prompt|password|token|csrfToken|cookie|authorization|secret|apiKey)$/i;
/** Identifiers and line metadata: logged as they are, since digit runs in IDs would look like phone numbers to the mask. */
const VERBATIM_KEYS = /^(id|time|level|context|event|kind|[a-z][A-Za-z]*Ids?)$/;
const MAX_STRING = 2_000;
const MAX_DEPTH = 4;

/** A copy of `value` safe to log: redacted keys, masked e-mail/card/phone numbers, bounded size. */
export function redactLogValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") {
    const masked = maskPii(value);
    return masked.length > MAX_STRING ? `${masked.slice(0, MAX_STRING)}…` : masked;
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof (value as { toHexString?: unknown }).toHexString === "function") return (value as { toHexString(): string }).toHexString();
  if (depth >= MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redactLogValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (REDACTED_KEYS.test(key)) out[key] = "[redacted]";
    else if (VERBATIM_KEYS.test(key) && typeof inner === "string") out[key] = inner.slice(0, 200);
    else out[key] = redactLogValue(inner, depth + 1);
  }
  return out;
}

type Level = "error" | "warn" | "info" | "debug" | "verbose" | "fatal";
const NEST_TO_LEVEL: Record<LogLevel, Level> = {
  log: "info",
  error: "error",
  warn: "warn",
  debug: "debug",
  verbose: "verbose",
  fatal: "fatal",
};

/**
 * One JSON object per line on stdout: `time`, `level`, `context`, `msg`, the
 * current `requestId`/`jobId`, and the fields of an object message
 * (`logger.log({ msg: "…", jobId, attempt })`). Every value goes through
 * `redactLogValue`, so message bodies and addresses never reach the logs.
 */
export class JsonLogger implements LoggerService {
  constructor(
    private readonly write: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
    private readonly now: () => Date = () => new Date(),
  ) {}

  log(message: unknown, ...params: unknown[]): void {
    this.emit("log", message, params);
  }
  error(message: unknown, ...params: unknown[]): void {
    this.emit("error", message, params);
  }
  warn(message: unknown, ...params: unknown[]): void {
    this.emit("warn", message, params);
  }
  debug(message: unknown, ...params: unknown[]): void {
    this.emit("debug", message, params);
  }
  verbose(message: unknown, ...params: unknown[]): void {
    this.emit("verbose", message, params);
  }
  fatal(message: unknown, ...params: unknown[]): void {
    this.emit("fatal", message, params);
  }

  private emit(level: LogLevel, message: unknown, params: unknown[]): void {
    // Nest passes the context as the last string parameter; `error` may pass a stack before it.
    const rest = [...params];
    const context = typeof rest[rest.length - 1] === "string" ? (rest.pop() as string) : undefined;
    const stack = level === "error" && typeof rest[0] === "string" ? (rest.shift() as string) : undefined;

    const line: Record<string, unknown> = { time: this.now().toISOString(), level: NEST_TO_LEVEL[level] };
    if (context) line.context = context;
    const correlation = currentLogContext();
    if (correlation?.requestId) line.requestId = correlation.requestId;
    if (correlation?.jobId) line.jobId = correlation.jobId;
    if (correlation?.trace) {
      line.traceId = correlation.trace.traceId;
      line.spanId = correlation.trace.spanId;
    }

    if (message instanceof Error) {
      line.msg = message.message;
      line.stack = message.stack;
    } else if (message !== null && typeof message === "object") {
      Object.assign(line, message);
    } else {
      line.msg = String(message);
    }
    if (stack) line.stack = stack;
    this.write(JSON.stringify(redactLogValue(line, -1)));
  }
}

/** JSON lines in production (or with LOG_FORMAT=json); Nest's coloured console otherwise. */
export function createAppLogger(format: "json" | "text"): LoggerService {
  return format === "json" ? new JsonLogger() : new ConsoleLogger();
}
