import { AsyncLocalStorage } from "node:async_hooks";
import { childSpan, formatTraceparent, type TraceContext } from "../tracing/trace-context";

/** Correlation IDs carried through a request, or through a job the request queued. */
export interface LogContext {
  requestId?: string;
  jobId?: string;
  /** W3C trace this work belongs to; logged as `traceId`/`spanId`. */
  trace?: TraceContext;
}

const storage = new AsyncLocalStorage<LogContext>();

export function currentLogContext(): LogContext | undefined {
  return storage.getStore();
}

/** Runs `fn` with `context` merged over the current one; every log line written inside carries it. */
export function withLogContext<T>(context: LogContext, fn: () => T): T {
  return storage.run({ ...storage.getStore(), ...context }, fn);
}

/**
 * `traceparent` for an outgoing call made inside the current context: a new
 * child span of the current one. Null outside any traced work.
 */
export function outgoingTraceparent(): string | null {
  const trace = storage.getStore()?.trace;
  return trace ? formatTraceparent(childSpan(trace)) : null;
}

/** `traceparent` naming the current span itself, e.g. to hand a queued job its parent. */
export function currentTraceparent(): string | null {
  const trace = storage.getStore()?.trace;
  return trace ? formatTraceparent(trace) : null;
}
