import { describe, expect, it } from "vitest";
import { REPORT_RANGE_MAX_DAYS, ReportRangeQuerySchema, reportEpochDay } from "./index";

describe("report contracts", () => {
  it("reads real dates only", () => {
    expect(reportEpochDay("1970-01-02")).toBe(1);
    expect(reportEpochDay("2028-02-29")).not.toBeNull();
    for (const bad of ["2026-02-30", "2027-02-29", "2026-13-01", "2026-1-01", "20261201", "2026-12-01T00:00", ""]) {
      expect(reportEpochDay(bad)).toBeNull();
    }
  });

  it("accepts a period of one day up to the limit, both ends included", () => {
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-12-01", to: "2026-12-01" }).success).toBe(true);
    // 2026-10-01 … 2026-12-31 is exactly 92 days.
    expect(REPORT_RANGE_MAX_DAYS).toBe(92);
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-10-01", to: "2026-12-31" }).success).toBe(true);
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-09-30", to: "2026-12-31" }).success).toBe(false);
  });

  it("refuses reversed periods, impossible dates and extra parameters", () => {
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-12-02", to: "2026-12-01" }).success).toBe(false);
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-02-30", to: "2026-03-01" }).success).toBe(false);
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-12-01", to: "2026-12-02", tenantId: "x" }).success).toBe(false);
    expect(ReportRangeQuerySchema.safeParse({ from: "2026-12-01" }).success).toBe(false);
  });
});
