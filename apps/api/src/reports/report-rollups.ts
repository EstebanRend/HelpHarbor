import { Inject, Injectable, Logger } from "@nestjs/common";
import { SLA_REPORT_METRICS_VERSION } from "@helpharbor/contracts";
import { type Db, MongoServerError, ObjectId } from "mongodb";
import { APP_CONFIG, type AppConfig } from "../config/env";
import { MONGO_DB } from "../database/database.module";
import { Collections, type ReportRollupDoc, type TenantDoc } from "../database/documents";
import { TenantScopedCollection } from "../database/tenant-scoped-collection";
import { ReportsService, reportTimeZone } from "./reports.service";
import { localDay, metricsDigest, shiftDate } from "./sla-metrics";

const DUPLICATE_KEY = 11000;

export interface RollupRunResult {
  tenants: number;
  /** Complete days looked at. */
  days: number;
  /** Rollups created or rewritten because the event log changed (or the time zone / metrics version did). */
  written: number;
  unchanged: number;
}

/**
 * Stores the SLA metrics of each workspace's recent complete local days
 * (yesterday and the `REPORT_ROLLUP_LOOKBACK_DAYS` − 1 days before it),
 * computed from the event log. A day whose digest still matches is left
 * alone; one that differs — a breach noticed late, an event replayed — is
 * rewritten. Idempotent, and safe to run concurrently: both runs compute the
 * same values from the same log.
 */
@Injectable()
export class ReportRollups {
  private readonly logger = new Logger("ReportRollups");
  private readonly rollups: TenantScopedCollection<ReportRollupDoc>;

  constructor(
    @Inject(MONGO_DB) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly reports: ReportsService,
  ) {
    this.rollups = new TenantScopedCollection(db.collection<ReportRollupDoc>(Collections.reportRollups));
  }

  async runOnce(now = new Date(), lookbackDays = this.config.REPORT_ROLLUP_LOOKBACK_DAYS): Promise<RollupRunResult> {
    const result: RollupRunResult = { tenants: 0, days: 0, written: 0, unchanged: 0 };
    // Workspaces are the one collection read without a tenant scope: they are the scopes.
    const tenants = await this.db
      .collection<TenantDoc>(Collections.tenants)
      .find({}, { projection: { _id: 1, timezone: 1 }, sort: { _id: 1 } })
      .toArray();
    for (const tenant of tenants) {
      result.tenants += 1;
      const outcome = await this.rollUpTenant(tenant._id, reportTimeZone(tenant), now, lookbackDays);
      result.days += outcome.days;
      result.written += outcome.written;
      result.unchanged += outcome.unchanged;
    }
    if (result.written > 0) this.logger.log(`wrote ${result.written} daily rollup(s) (${result.unchanged} unchanged) for ${result.tenants} workspace(s)`);
    return result;
  }

  async rollUpTenant(tenantId: ObjectId, timeZone: string, now: Date, lookbackDays: number): Promise<Omit<RollupRunResult, "tenants">> {
    // Only days that have ended in the workspace's time zone.
    const last = shiftDate(localDay(timeZone, now), -1);
    const first = shiftDate(last, -(lookbackDays - 1));
    const live = await this.reports.liveDays(tenantId, timeZone, first, last);
    const stored = new Map((await this.rollups.find({ tenantId, date: { $gte: first, $lte: last } }).toArray()).map((d) => [d.date, d]));

    let written = 0;
    for (const day of live) {
      const digest = metricsDigest(day);
      const existing = stored.get(day.date);
      if (existing && existing.digest === digest && existing.timeZone === timeZone && existing.metricsVersion === SLA_REPORT_METRICS_VERSION) continue;
      const values = {
        timeZone,
        metricsVersion: SLA_REPORT_METRICS_VERSION,
        ticketsCreated: day.ticketsCreated,
        firstResponseSecs: day.firstResponseSecs,
        resolutionSecs: day.resolutionSecs,
        breaches: day.breaches,
        digest,
        computedAt: now,
      };
      try {
        await this.rollups.updateOne({ tenantId, date: day.date }, { $set: values, $setOnInsert: { _id: new ObjectId() } }, { upsert: true });
      } catch (error) {
        // A concurrent run inserted the same day first; it wrote the same values.
        if (!(error instanceof MongoServerError && error.code === DUPLICATE_KEY)) throw error;
      }
      written += 1;
    }
    return { days: live.length, written, unchanged: live.length - written };
  }
}
