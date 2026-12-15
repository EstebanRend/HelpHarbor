import { Inject, Injectable } from "@nestjs/common";
import {
  KB_GAP_DRAFTS_MAX,
  SLA_REPORT_METRICS_VERSION,
  searchTerms,
  type KbGapReportResponse,
  type ReportRangeQuery,
  type SlaReconciliationResponse,
  type SlaReportDay,
  type SlaReportResponse,
} from "@helpharbor/contracts";
import { isValidTimeZone } from "@helpharbor/sla-engine";
import type { Db, ObjectId } from "mongodb";
import type { TenantAuthContext } from "../auth/auth-context";
import { MONGO_DB } from "../database/database.module";
import {
  Collections,
  type ReplyDraftDoc,
  type ReportRollupDoc,
  type TenantDoc,
  type TicketDoc,
  type TicketEventDoc,
} from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { type GapSignal, groupKbGaps } from "./kb-gaps";
import {
  REPORT_EVENT_TYPES,
  type DayMetrics,
  type ReportEvent,
  dailyMetrics,
  datesBetween,
  dayBounds,
  durationStats,
  mergeSorted,
  metricDifferences,
  ticketFacts,
} from "./sla-metrics";

/** The workspace's time zone for reports; UTC when the stored name is unusable. */
export function reportTimeZone(tenant: Pick<TenantDoc, "timezone">): string {
  return isValidTimeZone(tenant.timezone) ? tenant.timezone : "UTC";
}

/** A stored rollup in the form of live metrics. */
export function rollupMetrics(doc: ReportRollupDoc): DayMetrics {
  return {
    date: doc.date,
    ticketsCreated: doc.ticketsCreated,
    firstResponseSecs: doc.firstResponseSecs,
    resolutionSecs: doc.resolutionSecs,
    breaches: { firstResponse: doc.breaches.firstResponse, resolution: doc.breaches.resolution },
  };
}

/**
 * SLA and knowledge-base gap reports. Every query is scoped to the caller's
 * workspace (`TenantScopedCollection`), including the `$lookup` stage.
 */
@Injectable()
export class ReportsService {
  private readonly events: TenantScopedCollection<TicketEventDoc>;
  private readonly rollups: TenantScopedCollection<ReportRollupDoc>;
  private readonly drafts: TenantScopedCollection<ReplyDraftDoc>;
  private readonly tickets: TenantScopedCollection<TicketDoc>;

  constructor(@Inject(MONGO_DB) db: Db) {
    this.events = new TenantScopedCollection(db.collection<TicketEventDoc>(Collections.ticketEvents));
    this.rollups = new TenantScopedCollection(db.collection<ReportRollupDoc>(Collections.reportRollups));
    this.drafts = new TenantScopedCollection(db.collection<ReplyDraftDoc>(Collections.replyDrafts));
    this.tickets = new TenantScopedCollection(db.collection<TicketDoc>(Collections.tickets));
  }

  /**
   * Metrics of every local day from `from` to `to`, straight from the event
   * log: one aggregation finds the tickets with a relevant event in the
   * period, then reads each one's relevant events up to the period's end
   * (an earlier reply makes a reply inside the period not the first one).
   */
  async liveDays(tenantId: ObjectId, timeZone: string, from: string, to: string): Promise<DayMetrics[]> {
    const start = dayBounds(timeZone, from).start;
    const end = dayBounds(timeZone, to).end;
    const types = [...REPORT_EVENT_TYPES];
    const rows = await this.events
      .aggregate<{ _id: ObjectId; events: { type: TicketEventDoc["type"]; at: Date; to?: unknown }[] }>([
        { $match: { tenantId, type: { $in: types }, at: { $gte: start, $lt: end } } },
        { $group: { _id: "$ticketId" } },
        {
          $lookup: {
            from: Collections.ticketEvents,
            let: { ticketId: "$_id" },
            pipeline: [
              { $match: { tenantId, $expr: { $eq: ["$ticketId", "$$ticketId"] } } },
              { $match: { type: { $in: types }, at: { $lt: end } } },
              { $project: { _id: 0, type: 1, at: 1, to: "$payload.to" } },
            ],
            as: "events",
          },
        },
      ])
      .toArray();
    const events: ReportEvent[] = rows.flatMap((row) => row.events.map((e) => ({ ticketId: row._id.toHexString(), type: e.type, at: e.at, to: e.to })));
    return dailyMetrics(ticketFacts(events).values(), timeZone, from, to);
  }

  /** Stored rollups of the period that are still valid for this time zone and metrics version, by date. */
  async validRollups(tenantId: ObjectId, timeZone: string, from: string, to: string): Promise<Map<string, ReportRollupDoc>> {
    const docs = await this.rollups.find({ tenantId, date: { $gte: from, $lte: to } }).toArray();
    return new Map(docs.filter((d) => d.timeZone === timeZone && d.metricsVersion === SLA_REPORT_METRICS_VERSION).map((d) => [d.date, d]));
  }

  /**
   * Days with a valid rollup come from it; the others (today, days the job
   * has not reached, or after a time-zone change) are computed from the log.
   */
  async slaReport(auth: TenantAuthContext, query: ReportRangeQuery): Promise<SlaReportResponse> {
    const tenantId = auth.tenant.id;
    const timeZone = reportTimeZone(auth.tenant.doc);
    const stored = await this.validRollups(tenantId, timeZone, query.from, query.to);
    const live = new Map<string, DayMetrics>();
    const dates = datesBetween(query.from, query.to);
    const missing = dates.filter((date) => !stored.has(date));
    if (missing.length > 0) {
      for (const day of await this.liveDays(tenantId, timeZone, missing[0]!, missing[missing.length - 1]!)) live.set(day.date, day);
    }

    const days: (DayMetrics & { source: SlaReportDay["source"] })[] = dates.map((date) => {
      const rollup = stored.get(date);
      return rollup ? { ...rollupMetrics(rollup), source: "rollup" as const } : { ...live.get(date)!, source: "live" as const };
    });
    const firstResponse = mergeSorted(days.map((d) => d.firstResponseSecs));
    const resolution = mergeSorted(days.map((d) => d.resolutionSecs));
    return {
      timeZone,
      from: query.from,
      to: query.to,
      metricsVersion: SLA_REPORT_METRICS_VERSION,
      days: days.map((d) => ({
        date: d.date,
        ticketsCreated: d.ticketsCreated,
        firstResponse: durationStats(d.firstResponseSecs),
        resolution: durationStats(d.resolutionSecs),
        breaches: d.breaches,
        source: d.source,
      })),
      totals: {
        ticketsCreated: days.reduce((sum, d) => sum + d.ticketsCreated, 0),
        firstResponse: durationStats(firstResponse),
        resolution: durationStats(resolution),
        breaches: {
          firstResponse: days.reduce((sum, d) => sum + d.breaches.firstResponse, 0),
          resolution: days.reduce((sum, d) => sum + d.breaches.resolution, 0),
        },
      },
    };
  }

  /** Every stored rollup of the period compared with the event log as it is now. Writes nothing. */
  async reconciliation(auth: TenantAuthContext, query: ReportRangeQuery): Promise<SlaReconciliationResponse> {
    const tenantId = auth.tenant.id;
    const timeZone = reportTimeZone(auth.tenant.doc);
    const stored = await this.validRollups(tenantId, timeZone, query.from, query.to);
    const live = await this.liveDays(tenantId, timeZone, query.from, query.to);
    const days = live.map((day) => {
      const rollup = stored.get(day.date);
      if (!rollup) return { date: day.date, status: "missing" as const, differences: [], rollupComputedAt: null };
      const differences = metricDifferences(rollupMetrics(rollup), day);
      return {
        date: day.date,
        status: differences.length === 0 ? ("match" as const) : ("mismatch" as const),
        differences,
        rollupComputedAt: rollup.computedAt.toISOString(),
      };
    });
    const count = (status: string) => days.filter((d) => d.status === status).length;
    return { timeZone, from: query.from, to: query.to, days, summary: { match: count("match"), mismatch: count("mismatch"), missing: count("missing") } };
  }

  /**
   * Topics the knowledge base doesn't cover, from the reply drafts requested in
   * the period: no-coverage drafts and questions a written draft couldn't
   * answer. Only terms leave the API — never ticket or question text.
   */
  async kbGaps(auth: TenantAuthContext, query: ReportRangeQuery): Promise<KbGapReportResponse> {
    const tenantId = auth.tenant.id;
    const timeZone = reportTimeZone(auth.tenant.doc);
    const start = dayBounds(timeZone, query.from).start;
    const end = dayBounds(timeZone, query.to).end;
    const docs = await this.drafts
      .find(
        { tenantId, status: { $in: ["ready", "no_coverage", "failed"] }, createdAt: { $gte: start, $lt: end } },
        {
          projection: { ticketId: 1, status: 1, createdAt: 1, "retrieval.queryTerms": 1, unsupportedQuestions: 1 },
          sort: { createdAt: -1, _id: -1 },
          limit: KB_GAP_DRAFTS_MAX + 1,
        },
      )
      .toArray();
    const truncated = docs.length > KB_GAP_DRAFTS_MAX;
    const drafts = docs.slice(0, KB_GAP_DRAFTS_MAX);

    const ticketIds = [...new Map(drafts.map((d) => [d.ticketId.toHexString(), d.ticketId])).values()];
    const numbers = new Map(
      (await this.tickets.find({ tenantId, _id: { $in: ticketIds } }, { projection: { number: 1 } }).toArray()).map((t) => [t._id.toHexString(), t.number]),
    );
    const signals: GapSignal[] = [];
    let noCoverage = 0;
    let unanswered = 0;
    for (const draft of drafts) {
      const base = { ticketId: draft.ticketId.toHexString(), ticketNumber: numbers.get(draft.ticketId.toHexString()) ?? null, at: draft.createdAt };
      if (draft.status === "no_coverage") {
        noCoverage += 1;
        signals.push({ ...base, kind: "no_coverage", terms: draft.retrieval.queryTerms });
      } else if (draft.status === "ready") {
        for (const question of draft.unsupportedQuestions) {
          unanswered += 1;
          signals.push({ ...base, kind: "unanswered", terms: searchTerms(question) });
        }
      }
    }
    const { groups, ungrouped } = groupKbGaps(signals);
    return {
      timeZone,
      from: query.from,
      to: query.to,
      groups,
      totals: { drafts: drafts.length, noCoverage, unanswered, ungrouped },
      truncated,
    };
  }
}
