import type { NextFunction, Request, Response } from "express";

/**
 * Headers for every API response. The API only ever answers JSON (or an empty
 * body), so nothing it serves should be sniffed as HTML, framed, or allowed to
 * load anything if a browser does open it directly.
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
  res.setHeader("Referrer-Policy", "no-referrer");
  next();
}

const JSON_TYPE = /^application\/json\s*(?:;|$)/i;
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function hasBody(req: Request): boolean {
  const length = req.header("content-length");
  return req.header("transfer-encoding") !== undefined || (length !== undefined && length !== "0");
}

/**
 * Every API route takes JSON. Form and text bodies are what a cross-site
 * `<form>` can send without a CORS preflight, so they are refused with 415
 * before any parser reads them, instead of being parsed into a request body.
 */
export function jsonBodiesOnly(req: Request, res: Response, next: NextFunction): void {
  if (!BODY_METHODS.has(req.method) || !hasBody(req) || JSON_TYPE.test(req.header("content-type") ?? "")) {
    next();
    return;
  }
  res.status(415).json({
    error: {
      code: "unsupported_media_type",
      message: "Send the request body as application/json",
      requestId: req.requestId,
    },
  });
}
