import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { withLogContext } from "../logging/request-context";
import { formatTraceparent, startSpan } from "../tracing/trace-context";

const SAFE_ID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Accepts a well-formed `x-request-id` from a proxy, otherwise generates one,
 * echoes it back, and runs the rest of the request in a log context so every
 * log line (and every job the request queues) carries it.
 *
 * It also starts the request's span: inside the caller's W3C trace when a
 * valid `traceparent` arrives, else in a new trace. `traceresponse` tells the
 * caller which trace and span served it.
 */
export function requestId(req: Request, res: Response, next: NextFunction): void {
  const incoming = req.header("x-request-id");
  req.requestId = incoming && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("x-request-id", req.requestId);
  const trace = startSpan(req.header("traceparent"));
  res.setHeader("traceresponse", formatTraceparent(trace));
  withLogContext({ requestId: req.requestId, trace }, next);
}
