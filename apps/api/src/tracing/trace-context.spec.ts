import { childSpan, formatTraceparent, parseTraceparent, startSpan } from "./trace-context";

describe("trace context", () => {
  const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

  it("parses a valid version-00 traceparent", () => {
    expect(parseTraceparent(valid)).toEqual({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736", parentSpanId: "00f067aa0ba902b7", sampled: true });
    expect(parseTraceparent(valid.replace(/01$/, "00"))?.sampled).toBe(false);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["uppercase hex", valid.toUpperCase()],
    ["other version", valid.replace(/^00/, "01")],
    ["zero trace", `00-${"0".repeat(32)}-00f067aa0ba902b7-01`],
    ["zero span", `00-4bf92f3577b34da6a3ce929d0e0e4736-${"0".repeat(16)}-01`],
    ["short trace", "00-4bf92f3577b34da6a3ce929d0e0e47-00f067aa0ba902b7-01"],
    ["extra field", `${valid}-extra`],
    ["injection", `${valid}\r\nx-admin: 1`],
  ])("refuses a %s traceparent", (_name, header) => {
    expect(parseTraceparent(header)).toBeNull();
  });

  it("joins the caller's trace with a new span of its own", () => {
    const span = startSpan(valid);
    expect(span.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.spanId).not.toBe("00f067aa0ba902b7");
    expect(span.sampled).toBe(true);
  });

  it("starts a new sampled trace when the header is unusable", () => {
    const a = startSpan("garbage");
    const b = startSpan(undefined);
    expect(a.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.traceId).not.toBe(b.traceId);
    expect(a.sampled).toBe(true);
  });

  it("formats round-trip and child spans keep the trace", () => {
    const span = startSpan(valid.replace(/01$/, "00"));
    const header = formatTraceparent(span);
    expect(parseTraceparent(header)).toEqual({ traceId: span.traceId, parentSpanId: span.spanId, sampled: false });
    const child = childSpan(span);
    expect(child.traceId).toBe(span.traceId);
    expect(child.spanId).not.toBe(span.spanId);
    expect(child.sampled).toBe(false);
  });
});
