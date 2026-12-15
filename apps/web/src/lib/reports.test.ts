import type { KbGapReportResponse, SlaReportResponse } from "@helpharbor/contracts";
import { describe, expect, it } from "vitest";
import {
  chartSummary,
  csvCell,
  defaultRange,
  exportFileName,
  formatMinutes,
  kbGapsCsv,
  loadSlaReport,
  readReportRange,
  slaReportCsv,
  toCsv,
} from "./reports";

const NOW = new Date("2026-11-03T00:30:00Z");

const stats = (count: number, medianMins: number | null, p90Mins: number | null) => ({ count, medianMins, p90Mins });

const report: SlaReportResponse = {
  timeZone: "Europe/Madrid",
  from: "2026-10-24",
  to: "2026-10-26",
  metricsVersion: 1,
  days: [
    { date: "2026-10-24", ticketsCreated: 2, firstResponse: stats(2, 12, 30), resolution: stats(0, null, null), breaches: { firstResponse: 0, resolution: 0 }, source: "rollup" },
    { date: "2026-10-25", ticketsCreated: 5, firstResponse: stats(3, 45.5, 90), resolution: stats(1, 600, 600), breaches: { firstResponse: 1, resolution: 1 }, source: "rollup" },
    { date: "2026-10-26", ticketsCreated: 0, firstResponse: stats(0, null, null), resolution: stats(0, null, null), breaches: { firstResponse: 0, resolution: 0 }, source: "live" },
  ],
  totals: { ticketsCreated: 7, firstResponse: stats(5, 30, 90), resolution: stats(1, 600, 600), breaches: { firstResponse: 1, resolution: 1 } },
};

describe("report period", () => {
  it("defaults to the 28 complete local days before today in the workspace zone", () => {
    // 00:30 UTC on 3 Nov is still 2 Nov in New York.
    expect(defaultRange(NOW, "America/New_York")).toEqual({ from: "2026-10-05", to: "2026-11-01" });
    expect(defaultRange(NOW, "Europe/Madrid")).toEqual({ from: "2026-10-06", to: "2026-11-02" });
    expect(defaultRange(NOW, "Not/AZone")).toEqual({ from: "2026-10-06", to: "2026-11-02" });
  });

  it("keeps a valid period from the URL and refuses what the API would refuse", () => {
    expect(readReportRange({ from: "2026-09-01", to: "2026-09-30" }, NOW, "UTC")).toEqual({
      range: { from: "2026-09-01", to: "2026-09-30" },
      notice: null,
    });
    for (const params of [
      { from: "2026-02-30", to: "2026-03-01" },
      { from: "2026-03-02", to: "2026-03-01" },
      { from: "2026-01-01", to: "2026-04-03" },
      { from: ["2026-01-01", "2026-01-02"], to: "2026-01-03" },
      { from: "2026-01-01" },
    ]) {
      const state = readReportRange(params, NOW, "UTC");
      expect(state.range).toEqual(defaultRange(NOW, "UTC"));
      expect(state.notice).toMatch(/can't be shown/);
    }
  });
});

describe("CSV export", () => {
  it("neutralizes cells a spreadsheet would run as formulas", () => {
    for (const value of ["=HYPERLINK(\"http://x\")", "+1+2", "-2+3", "@SUM(A1)", "\t=1", "\r=1", "  =1"]) {
      expect(csvCell(value).startsWith(`"'`)).toBe(true);
    }
    expect(csvCell('say "hi", ok')).toBe('"say ""hi"", ok"');
    expect(csvCell("refund\nplease")).toBe('"refund\nplease"');
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell(45.5)).toBe("45.5");
    expect(csvCell(null)).toBe("");
    expect(csvCell(Number.NaN)).toBe("");
  });

  it("writes a BOM and CRLF line ends", () => {
    expect(toCsv([["a", 1], ["b", 2]])).toBe('\uFEFF"a",1\r\n"b",2\r\n');
  });

  it("exports every day plus a total row that matches the report", () => {
    const lines = slaReportCsv(report).replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines).toHaveLength(1 + report.days.length + 1);
    expect(lines[0]!.split(",")[0]).toBe('"date"');
    expect(lines[2]).toBe('"2026-10-25",5,3,45.5,90,1,600,600,1,1,"rollup"');
    expect(lines[3]).toBe('"2026-10-26",0,0,,,0,,,0,0,"live"');
    expect(lines[4]).toBe('"total",7,5,30,90,1,600,600,1,1,');
  });

  it("escapes hostile gap terms", () => {
    const gaps: KbGapReportResponse = {
      timeZone: "UTC",
      from: "2026-10-01",
      to: "2026-10-31",
      groups: [
        {
          terms: ["=cmd", "refund"],
          tickets: 3,
          noCoverage: 2,
          unanswered: 1,
          firstSeenAt: "2026-10-02T10:00:00.000Z",
          lastSeenAt: "2026-10-20T10:00:00.000Z",
          ticketNumbers: [42, 17],
        },
      ],
      totals: { drafts: 9, noCoverage: 2, unanswered: 1, ungrouped: 0 },
      truncated: false,
    };
    const lines = kbGapsCsv(gaps).replace(/^\uFEFF/, "").trimEnd().split("\r\n");
    expect(lines[1]).toBe('"\'=cmd refund",3,2,1,"2026-10-02T10:00:00.000Z","2026-10-20T10:00:00.000Z","#42 #17"');
  });

  it("names files after the report and period", () => {
    expect(exportFileName("kb-gaps", { from: "2026-10-01", to: "2026-10-31" })).toBe("helpharbor-kb-gaps-2026-10-01-to-2026-10-31.csv");
  });
});

describe("chart text", () => {
  it("states what the bars show", () => {
    expect(chartSummary(report)).toBe(
      "7 tickets were received in the 3 days from 2026-10-24 to 2026-10-26; the busiest day was 2026-10-25 with 5; 2 SLA targets were missed on 1 day.",
    );
  });

  it("says so when nothing happened", () => {
    const quiet = { ...report, days: [report.days[2]!], from: "2026-10-26", to: "2026-10-26", totals: { ...report.totals, ticketsCreated: 0, breaches: { firstResponse: 0, resolution: 0 } } };
    expect(chartSummary(quiet)).toBe("No tickets were received and no SLA target was missed in the 1 day from 2026-10-26 to 2026-10-26.");
  });

  it("formats minutes for people", () => {
    expect([formatMinutes(null), formatMinutes(42), formatMinutes(45.5), formatMinutes(60), formatMinutes(185), formatMinutes(3120)]).toEqual([
      "—",
      "42 min",
      "45.5 min",
      "1 h",
      "3 h 5 min",
      "2 d 4 h",
    ]);
  });
});

describe("loading reports", () => {
  const respond = (status: number, body: unknown) => async () => new Response(JSON.stringify(body), { status });

  it("tells a refused agent apart from other failures", async () => {
    const range = { from: "2026-10-24", to: "2026-10-26" };
    expect((await loadSlaReport(respond(403, { error: { code: "forbidden" } }), range)).state).toBe("forbidden");
    expect((await loadSlaReport(respond(401, {}), range)).state).toBe("unauthenticated");
    expect(await loadSlaReport(respond(200, { nope: true }), range)).toEqual({ state: "error", reason: "The API returned an unexpected payload." });
    expect(await loadSlaReport(respond(200, report), range)).toEqual({ state: "ok", data: report });
  });

  it("asks the API for exactly the period", async () => {
    let asked = "";
    await loadSlaReport(async (path) => {
      asked = path;
      return new Response("{}", { status: 500 });
    }, { from: "2026-10-24", to: "2026-10-26" });
    expect(asked).toBe("/api/v1/reports/sla?from=2026-10-24&to=2026-10-26");
  });
});
