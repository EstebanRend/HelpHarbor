import { randomBytes } from "node:crypto";

/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/), version 00.
 * HelpHarbor joins the caller's trace when it sends a valid `traceparent`,
 * starts its own span inside it, and passes the trace on to the model
 * provider and to queued jobs, so one trace ID ties a request, its jobs and
 * its AI calls together in the logs and in any tracing backend in front.
 */
export interface TraceContext {
  /** 32 lowercase hex digits, never all zeros. */
  traceId: string;
  /** 16 lowercase hex digits, never all zeros: this service's span. */
  spanId: string;
  /** Whether the caller asked for the trace to be recorded. */
  sampled: boolean;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = "0".repeat(32);
const ZERO_SPAN = "0".repeat(16);

function nonZeroHex(bytes: number): string {
  for (;;) {
    const hex = randomBytes(bytes).toString("hex");
    if (!/^0+$/.test(hex)) return hex;
  }
}

/** Parses a version-00 `traceparent`; anything malformed (or the all-zero IDs) is null. */
export function parseTraceparent(header: string | undefined | null): { traceId: string; parentSpanId: string; sampled: boolean } | null {
  if (typeof header !== "string") return null;
  const match = TRACEPARENT.exec(header.trim());
  if (!match) return null;
  const [, traceId, parentSpanId, flags] = match as unknown as [string, string, string, string];
  if (traceId === ZERO_TRACE || parentSpanId === ZERO_SPAN) return null;
  return { traceId, parentSpanId, sampled: (parseInt(flags, 16) & 1) === 1 };
}

/** A new span: inside the caller's trace when `traceparent` is valid, else at the root of a new sampled trace. */
export function startSpan(traceparent: string | undefined | null): TraceContext {
  const parent = parseTraceparent(traceparent);
  return {
    traceId: parent?.traceId ?? nonZeroHex(16),
    spanId: nonZeroHex(8),
    sampled: parent ? parent.sampled : true,
  };
}

/** A child span of `context`, e.g. for a queued job or an outgoing call. */
export function childSpan(context: TraceContext): TraceContext {
  return { traceId: context.traceId, spanId: nonZeroHex(8), sampled: context.sampled };
}

export function formatTraceparent(context: TraceContext): string {
  return `00-${context.traceId}-${context.spanId}-${context.sampled ? "01" : "00"}`;
}
