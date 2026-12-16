import { Logger } from "@nestjs/common";
import { JsonLogger, redactLogValue } from "./json-logger";
import { withLogContext } from "./request-context";

describe("JsonLogger", () => {
  const lines: Record<string, unknown>[] = [];
  const logger = new JsonLogger((line) => lines.push(JSON.parse(line) as Record<string, unknown>), () => new Date("2026-12-09T10:00:00Z"));

  beforeEach(() => {
    lines.length = 0;
  });

  it("writes one JSON object per line with level, context and the current correlation IDs", () => {
    withLogContext({ requestId: "req-12345678" }, () => {
      withLogContext({ jobId: "triage-abc" }, () => logger.log({ msg: "job completed", attempt: 2 }, "Jobs"));
    });
    logger.warn("no context here");
    expect(lines).toEqual([
      { time: "2026-12-09T10:00:00.000Z", level: "info", context: "Jobs", requestId: "req-12345678", jobId: "triage-abc", msg: "job completed", attempt: 2 },
      { time: "2026-12-09T10:00:00.000Z", level: "warn", msg: "no context here" },
    ]);
  });

  it("adds the trace and span of the current context", () => {
    const trace = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "00f067aa0ba902b7", sampled: true };
    withLogContext({ requestId: "req-12345678", trace }, () => logger.log("traced", "Http"));
    expect(lines[0]).toMatchObject({ requestId: "req-12345678", traceId: trace.traceId, spanId: trace.spanId, msg: "traced" });
  });

  it("keeps the request ID across awaits", async () => {
    await withLogContext({ requestId: "req-async-01" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      logger.log("after a timer", "Http");
    });
    expect(lines[0]).toMatchObject({ requestId: "req-async-01", context: "Http" });
  });

  it("redacts message bodies and credentials and masks addresses, cards and phone numbers", () => {
    logger.error(
      { msg: "send failed for dana.pike@northwind.example", bodyText: "My card is 4111 1111 1111 1111", subject: "Refund", token: "abc", attempt: 1, nested: { password: "x", note: "call +1 415 555 0100" } },
      undefined,
      "Mail",
    );
    const line = JSON.stringify(lines[0]);
    expect(line).not.toMatch(/dana\.pike|4111|Refund|555 0100/);
    expect(lines[0]).toMatchObject({ level: "error", context: "Mail", bodyText: "[redacted]", subject: "[redacted]", token: "[redacted]", attempt: 1 });
    expect(lines[0]!.msg).toBe("send failed for [email]");
    expect((lines[0]!.nested as Record<string, unknown>).password).toBe("[redacted]");
  });

  it("logs identifiers verbatim even when they are long digit runs", () => {
    logger.log({ msg: "x", requestId: "4155550100-2026", tenantId: "6741a0000000000000000101", ticketIds: "1234567890" }, "Http");
    expect(lines[0]).toMatchObject({ requestId: "4155550100-2026", tenantId: "6741a0000000000000000101", ticketIds: "1234567890" });
  });

  it("keeps the stack Nest passes with errors", () => {
    logger.error("GET /api/v1/x failed", "Error: boom\n    at handler", "Http");
    expect(lines[0]).toMatchObject({ msg: "GET /api/v1/x failed", stack: "Error: boom\n    at handler", context: "Http" });
  });

  it("is what Nest loggers write through once installed", () => {
    Logger.overrideLogger(logger);
    try {
      new Logger("Jobs").log({ msg: "hello", event: "job.attempt" });
    } finally {
      Logger.overrideLogger(["log", "error", "warn", "debug", "verbose", "fatal"]);
    }
    expect(lines.at(-1)).toMatchObject({ level: "info", context: "Jobs", msg: "hello", event: "job.attempt" });
  });

  it("bounds what it copies", () => {
    expect(redactLogValue("x".repeat(3000))).toHaveLength(2001);
    expect(redactLogValue({ a: { b: { c: { d: { e: 1 } } } } })).toEqual({ a: { b: { c: { d: "[truncated]" } } } });
    expect(redactLogValue(new Date("2026-01-01T00:00:00Z"))).toBe("2026-01-01T00:00:00.000Z");
  });
});
