import {
  KbGapReportResponseSchema,
  REPORT_RANGE_MAX_DAYS,
  ReportRangeQuerySchema,
  SlaReconciliationResponseSchema,
  SlaReportResponseSchema,
  reportEpochDay,
  type DurationStats,
  type KbGapReportResponse,
  type ReportRangeQuery,
  type SlaReconciliationResponse,
  type SlaReportResponse,
} from "@helpharbor/contracts";
import type { ApiGet } from "./ticket-api";

/**
 * Reports dashboard helpers: the period in the URL, API reads, the text that
 * describes each chart for screen readers, and CSV export that spreadsheets
 * can't turn into formulas.
 */

/** Length of the default period: the last 28 complete local days of the workspace. */
export const DEFAULT_REPORT_DAYS = 28;

export const REPORT_KINDS = ["sla", "kb-gaps"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

/** Outcome of one report read. `forbidden` is the API's answer to agents. */
export type ReportRead<T> =
  | { state: "ok"; data: T }
  | { state: "unauthenticated" }
  | { state: "forbidden" }
  | { state: "error"; reason: string };

interface Parser<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false };
}

function dateOfEpochDay(day: number): string {
  return new Date(day * 86_400_000).toISOString().slice(0, 10);
}

/** Today's calendar date in the time zone (`YYYY-MM-DD`); UTC when the zone is unusable. */
export function localToday(now: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  } catch {
    return now.toISOString().slice(0, 10);
  }
}

/** The default period: the {@link DEFAULT_REPORT_DAYS} local days before today (today is still running). */
export function defaultRange(now: Date, timeZone: string): ReportRangeQuery {
  const today = reportEpochDay(localToday(now, timeZone))!;
  return { from: dateOfEpochDay(today - DEFAULT_REPORT_DAYS), to: dateOfEpochDay(today - 1) };
}

export interface ReportRangeState {
  range: ReportRangeQuery;
  /** Set when the URL asked for a period the API would refuse; the default period is shown instead. */
  notice: string | null;
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Reads `from`/`to` from the URL with the API's own rules; anything invalid falls back to the default period. */
export function readReportRange(params: Record<string, string | string[] | undefined>, now: Date, timeZone: string): ReportRangeState {
  const from = single(params.from);
  const to = single(params.to);
  if (from === undefined && to === undefined) return { range: defaultRange(now, timeZone), notice: null };
  const parsed = ReportRangeQuerySchema.safeParse({ from, to });
  if (parsed.success) return { range: parsed.data, notice: null };
  return {
    range: defaultRange(now, timeZone),
    notice: `That period can't be shown: give two real dates, the first not after the second, at most ${REPORT_RANGE_MAX_DAYS} days apart. Showing the last ${DEFAULT_REPORT_DAYS} days instead.`,
  };
}

export function rangeQuery(range: ReportRangeQuery): string {
  return new URLSearchParams({ from: range.from, to: range.to }).toString();
}

async function read<T>(get: ApiGet, path: string, schema: Parser<T>): Promise<ReportRead<T>> {
  let response: Response;
  try {
    response = await get(path);
  } catch {
    return { state: "error", reason: "The API is unreachable." };
  }
  if (response.status === 401) return { state: "unauthenticated" };
  if (response.status === 403) return { state: "forbidden" };
  if (!response.ok) return { state: "error", reason: `The API answered HTTP ${response.status}.` };
  const parsed = schema.safeParse(await response.json().catch(() => null));
  return parsed.success ? { state: "ok", data: parsed.data } : { state: "error", reason: "The API returned an unexpected payload." };
}

export function loadSlaReport(get: ApiGet, range: ReportRangeQuery): Promise<ReportRead<SlaReportResponse>> {
  return read(get, `/api/v1/reports/sla?${rangeQuery(range)}`, SlaReportResponseSchema);
}

export function loadReconciliation(get: ApiGet, range: ReportRangeQuery): Promise<ReportRead<SlaReconciliationResponse>> {
  return read(get, `/api/v1/reports/sla/reconciliation?${rangeQuery(range)}`, SlaReconciliationResponseSchema);
}

export function loadKbGaps(get: ApiGet, range: ReportRangeQuery): Promise<ReportRead<KbGapReportResponse>> {
  return read(get, `/api/v1/reports/kb-gaps?${rangeQuery(range)}`, KbGapReportResponseSchema);
}

/** Minutes as `42 min`, `3 h 5 min` or `2 d 4 h`; `—` without data. */
export function formatMinutes(mins: number | null): string {
  if (mins === null) return "—";
  if (mins < 60) return `${Number.isInteger(mins) ? mins : mins.toFixed(1)} min`;
  const total = Math.round(mins);
  const days = Math.floor(total / 1440);
  const hours = Math.floor((total % 1440) / 60);
  const rest = total % 60;
  if (days > 0) return hours > 0 ? `${days} d ${hours} h` : `${days} d`;
  return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
}

export function describeDuration(stats: DurationStats): string {
  if (stats.count === 0) return "no tickets";
  return `median ${formatMinutes(stats.medianMins)}, 90th percentile ${formatMinutes(stats.p90Mins)} over ${stats.count} ticket${stats.count === 1 ? "" : "s"}`;
}

export interface ChartBar {
  date: string;
  created: number;
  breaches: number;
}

export function chartBars(report: SlaReportResponse): ChartBar[] {
  return report.days.map((day) => ({
    date: day.date,
    created: day.ticketsCreated,
    breaches: day.breaches.firstResponse + day.breaches.resolution,
  }));
}

/**
 * What the daily chart shows, in words, for its caption: the same facts a
 * sighted reader takes from the bars (total, busiest day, breach days).
 */
export function chartSummary(report: SlaReportResponse): string {
  const bars = chartBars(report);
  const created = report.totals.ticketsCreated;
  const breaches = report.totals.breaches.firstResponse + report.totals.breaches.resolution;
  const span = `${bars.length} day${bars.length === 1 ? "" : "s"} from ${report.from} to ${report.to}`;
  if (created === 0 && breaches === 0) return `No tickets were received and no SLA target was missed in the ${span}.`;
  const busiest = bars.reduce((best, bar) => (bar.created > best.created ? bar : best), bars[0]!);
  const breachDays = bars.filter((bar) => bar.breaches > 0).length;
  const parts = [`${created} ticket${created === 1 ? " was" : "s were"} received in the ${span}`];
  if (busiest.created > 0) parts.push(`the busiest day was ${busiest.date} with ${busiest.created}`);
  parts.push(
    breaches === 0
      ? "no SLA target was missed"
      : `${breaches} SLA target${breaches === 1 ? " was" : "s were"} missed on ${breachDays} day${breachDays === 1 ? "" : "s"}`,
  );
  return `${parts.join("; ")}.`;
}

// ---------------------------------------------------------------- CSV export

/**
 * One CSV cell. Text a spreadsheet would read as a formula (starting with
 * `=`, `+`, `-`, `@`, tab or carriage return, also after leading spaces) gets
 * a leading apostrophe; every text cell is quoted with doubled quotes. Numbers
 * are written as they are.
 */
export function csvCell(value: string | number | null): string {
  if (value === null) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const risky = /^[\s]*[=+\-@\t\r]/.test(value) || /^[\t\r]/.test(value);
  const text = risky ? `'${value}` : value;
  return `"${text.replace(/"/g, '""')}"`;
}

/** Rows to CSV with CRLF line ends (RFC 4180) and a UTF-8 byte-order mark so spreadsheets read accents. */
export function toCsv(rows: ReadonlyArray<ReadonlyArray<string | number | null>>): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function slaReportCsv(report: SlaReportResponse): string {
  const header = [
    "date",
    "tickets_created",
    "first_response_count",
    "first_response_median_mins",
    "first_response_p90_mins",
    "resolution_count",
    "resolution_median_mins",
    "resolution_p90_mins",
    "first_response_breaches",
    "resolution_breaches",
    "source",
  ];
  const line = (
    label: string,
    d: Pick<SlaReportResponse["totals"], "ticketsCreated" | "firstResponse" | "resolution" | "breaches">,
    source: string | null,
  ) => [
    label,
    d.ticketsCreated,
    d.firstResponse.count,
    d.firstResponse.medianMins,
    d.firstResponse.p90Mins,
    d.resolution.count,
    d.resolution.medianMins,
    d.resolution.p90Mins,
    d.breaches.firstResponse,
    d.breaches.resolution,
    source,
  ];
  return toCsv([header, ...report.days.map((day) => line(day.date, day, day.source)), line("total", report.totals, null)]);
}

export function kbGapsCsv(report: KbGapReportResponse): string {
  const header = ["topic", "tickets", "no_coverage", "unanswered", "first_seen_at", "last_seen_at", "example_tickets"];
  return toCsv([
    header,
    ...report.groups.map((g) => [
      g.terms.join(" "),
      g.tickets,
      g.noCoverage,
      g.unanswered,
      g.firstSeenAt,
      g.lastSeenAt,
      g.ticketNumbers.map((n) => `#${n}`).join(" "),
    ]),
  ]);
}

/** File name of an export, e.g. `helpharbor-sla-2026-11-01-to-2026-11-28.csv`. */
export function exportFileName(kind: ReportKind, range: ReportRangeQuery): string {
  return `helpharbor-${kind}-${range.from}-to-${range.to}.csv`;
}

export function isReportKind(value: unknown): value is ReportKind {
  return typeof value === "string" && (REPORT_KINDS as readonly string[]).includes(value);
}
