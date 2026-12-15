import { z } from "zod";

/**
 * Lead reports: SLA performance per local day of the workspace and the
 * knowledge-base gap report. Dates are calendar dates in the workspace's time
 * zone (`YYYY-MM-DD`); a day runs from local midnight to the next local
 * midnight, so it is 23 or 25 hours long on clock-change days.
 */

/** Longest period one report request may cover, in days (both ends included). */
export const REPORT_RANGE_MAX_DAYS = 92;
/** Version of the metric definitions in `docs/reports/metrics.md`; rollups of another version are recomputed. */
export const SLA_REPORT_METRICS_VERSION = 1;
/** Most groups the KB gap report returns. */
export const KB_GAP_GROUPS_MAX = 50;
/** Most drafts the KB gap report reads for one period; `truncated` says when more existed. */
export const KB_GAP_DRAFTS_MAX = 5_000;
/** Most terms shown for one gap group. */
export const KB_GAP_LABEL_TERMS = 5;
/** Most ticket numbers listed per gap group, newest first. */
export const KB_GAP_SAMPLE_TICKETS = 5;

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01 of a valid `YYYY-MM-DD`, else null (e.g. `2026-02-30`). */
export function reportEpochDay(value: string): number | null {
  const match = LOCAL_DATE.exec(value);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return ms / 86_400_000;
}

export const ReportDateSchema = z.string().refine((value) => reportEpochDay(value) !== null, { message: "must be a real date as YYYY-MM-DD" });

/** Query of every report: `from` and `to` are local dates of the workspace, both included. */
export const ReportRangeQuerySchema = z
  .strictObject({ from: ReportDateSchema, to: ReportDateSchema })
  .superRefine((range, ctx) => {
    const from = reportEpochDay(range.from);
    const to = reportEpochDay(range.to);
    if (from === null || to === null) return;
    if (to < from) ctx.addIssue({ code: "custom", path: ["to"], message: "must not be before from" });
    else if (to - from + 1 > REPORT_RANGE_MAX_DAYS) {
      ctx.addIssue({ code: "custom", path: ["to"], message: `a report covers at most ${REPORT_RANGE_MAX_DAYS} days` });
    }
  });
export type ReportRangeQuery = z.infer<typeof ReportRangeQuerySchema>;

/** Count and nearest-rank median / 90th percentile of durations, in minutes (one decimal); null without data. */
export const DurationStatsSchema = z.object({
  count: z.number().int().min(0),
  medianMins: z.number().min(0).nullable(),
  p90Mins: z.number().min(0).nullable(),
});
export type DurationStats = z.infer<typeof DurationStatsSchema>;

export const SlaBreachCountsSchema = z.object({
  firstResponse: z.number().int().min(0),
  resolution: z.number().int().min(0),
});
export type SlaBreachCounts = z.infer<typeof SlaBreachCountsSchema>;

export const SlaReportDaySchema = z.object({
  date: ReportDateSchema,
  /** Tickets received that day. */
  ticketsCreated: z.number().int().min(0),
  /** Tickets whose first public agent reply was sent that day, timed from when the ticket was received. */
  firstResponse: DurationStatsSchema,
  /** Tickets first solved that day, timed from when the ticket was received. */
  resolution: DurationStatsSchema,
  /** SLA targets missed that day (the instant the target ran out, not when it was noticed). */
  breaches: SlaBreachCountsSchema,
  /** `rollup`: a stored daily rollup; `live`: computed from the event log for this request. */
  source: z.enum(["rollup", "live"]),
});
export type SlaReportDay = z.infer<typeof SlaReportDaySchema>;

/** Response of `GET /api/v1/reports/sla?from&to` (leads and admins). */
export const SlaReportResponseSchema = z.object({
  timeZone: z.string().min(1),
  from: ReportDateSchema,
  to: ReportDateSchema,
  metricsVersion: z.literal(SLA_REPORT_METRICS_VERSION),
  /** One per date, oldest first, including days without activity. */
  days: z.array(SlaReportDaySchema),
  /** Over the whole period; medians are taken over every duration, not over daily medians. */
  totals: z.object({
    ticketsCreated: z.number().int().min(0),
    firstResponse: DurationStatsSchema,
    resolution: DurationStatsSchema,
    breaches: SlaBreachCountsSchema,
  }),
});
export type SlaReportResponse = z.infer<typeof SlaReportResponseSchema>;

export const ROLLUP_RECONCILIATION_STATUSES = ["match", "mismatch", "missing"] as const;

/** Response of `GET /api/v1/reports/sla/reconciliation?from&to`: stored rollups against the event log. */
export const SlaReconciliationResponseSchema = z.object({
  timeZone: z.string().min(1),
  from: ReportDateSchema,
  to: ReportDateSchema,
  days: z.array(
    z.object({
      date: ReportDateSchema,
      status: z.enum(ROLLUP_RECONCILIATION_STATUSES),
      /** Fields that differ, e.g. `breaches.resolution`; empty unless `mismatch`. */
      differences: z.array(z.string()),
      rollupComputedAt: z.iso.datetime().nullable(),
    }),
  ),
  summary: z.object({
    match: z.number().int().min(0),
    mismatch: z.number().int().min(0),
    missing: z.number().int().min(0),
  }),
});
export type SlaReconciliationResponse = z.infer<typeof SlaReconciliationResponseSchema>;

/** One missing knowledge-base topic: drafts whose questions share most of their terms. */
export const KbGapGroupSchema = z.object({
  /** Most frequent terms of the group, most frequent first; the group's label. */
  terms: z.array(z.string()).min(1).max(KB_GAP_LABEL_TERMS),
  /** Distinct tickets that hit the gap. */
  tickets: z.number().int().min(1),
  /** No relevant article was found, so no draft was written. */
  noCoverage: z.number().int().min(0),
  /** Questions a written draft could not answer from its sources. */
  unanswered: z.number().int().min(0),
  firstSeenAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  /** Up to five ticket numbers, newest first, to read real examples. */
  ticketNumbers: z.array(z.number().int().positive()).max(KB_GAP_SAMPLE_TICKETS),
});
export type KbGapGroup = z.infer<typeof KbGapGroupSchema>;

/** Response of `GET /api/v1/reports/kb-gaps?from&to` (leads and admins). */
export const KbGapReportResponseSchema = z.object({
  timeZone: z.string().min(1),
  from: ReportDateSchema,
  to: ReportDateSchema,
  /** Most tickets first. */
  groups: z.array(KbGapGroupSchema).max(KB_GAP_GROUPS_MAX),
  totals: z.object({
    /** Drafts requested in the period. */
    drafts: z.number().int().min(0),
    noCoverage: z.number().int().min(0),
    unanswered: z.number().int().min(0),
    /** Gap signals left out because none of their terms is usable (numbers, masked personal data). */
    ungrouped: z.number().int().min(0),
  }),
  /** True when the period had more than the drafts read; the oldest were left out. */
  truncated: z.boolean(),
});
export type KbGapReportResponse = z.infer<typeof KbGapReportResponseSchema>;
