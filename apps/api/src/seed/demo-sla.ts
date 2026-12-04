import { SlaCalendarInputSchema, type SlaCalendarInputBody, type TicketPriority } from "@helpharbor/contracts";
import { calendarIssues } from "@helpharbor/sla-engine";
import { type Db, ObjectId } from "mongodb";
import { Collections, type SlaCalendarDoc, type SlaPolicyDoc } from "../database/documents";
import { normalizeCalendar } from "../sla/sla-terms";
import { DEMO_TENANTS } from "./demo-identities";

const SEED_TIME = new Date("2026-11-30T09:00:00.000Z");

const weekdays = (windows: { start: string; end: string }[]) => ({
  mon: windows,
  tue: windows,
  wed: windows,
  thu: windows,
  fri: windows,
});

/** Version 1 of each demo workspace's calendar, keyed by tenant slug. */
export const DEMO_CALENDARS: Readonly<Record<string, SlaCalendarInputBody>> = {
  "acme-cloud": {
    timeZone: "Europe/Madrid",
    weekly: weekdays([{ start: "09:00", end: "18:00" }]),
    holidays: ["2026-12-08", "2026-12-25", "2027-01-01", "2027-01-06"],
  },
  "globex-hosting": {
    timeZone: "America/Bogota",
    weekly: { ...weekdays([{ start: "08:00", end: "12:00" }, { start: "13:00", end: "17:00" }]), sat: [{ start: "09:00", end: "12:00" }] },
    holidays: ["2026-12-08", "2026-12-25", "2027-01-01", "2027-01-11"],
  },
  "tidewater-telecom": {
    timeZone: "America/New_York",
    weekly: weekdays([{ start: "08:00", end: "20:00" }]),
    holidays: ["2026-11-26", "2026-12-25", "2027-01-01", "2027-01-18"],
  },
};

/** Version 1 of the policies, the same in every demo workspace (business minutes). */
export const DEMO_POLICIES: Readonly<Record<TicketPriority, { firstResponseMins: number; resolutionMins: number }>> = {
  urgent: { firstResponseMins: 60, resolutionMins: 480 },
  high: { firstResponseMins: 240, resolutionMins: 1440 },
  normal: { firstResponseMins: 480, resolutionMins: 2880 },
  low: { firstResponseMins: 1440, resolutionMins: 7200 },
};

export interface SlaSeedSummary {
  inserted: number;
  unchanged: number;
}

/**
 * Inserts version 1 of each demo calendar and policy once. Later runs leave
 * every version alone, so an admin's saved versions (2, 3, …) stay current.
 */
export async function seedDemoSla(db: Db): Promise<SlaSeedSummary> {
  const calendars = db.collection<SlaCalendarDoc>(Collections.slaCalendars);
  const policies = db.collection<SlaPolicyDoc>(Collections.slaPolicies);
  let inserted = 0;
  let unchanged = 0;
  const count = (upserted: number) => (upserted === 1 ? (inserted += 1) : (unchanged += 1));

  for (const tenant of DEMO_TENANTS) {
    const tenantId = new ObjectId(tenant._id);
    const draft = DEMO_CALENDARS[tenant.slug];
    if (!draft) throw new Error(`no demo calendar for ${tenant.slug}`);
    const input = SlaCalendarInputSchema.parse(draft);
    const issues = calendarIssues(input);
    if (issues.length > 0) throw new Error(`demo calendar of ${tenant.slug} is invalid: ${issues.map((i) => i.path).join(", ")}`);
    const calendar: Omit<SlaCalendarDoc, "_id" | "tenantId" | "version"> = {
      ...normalizeCalendar(input),
      createdBy: null,
      createdAt: SEED_TIME,
    };
    count((await calendars.updateOne({ tenantId, version: 1 }, { $setOnInsert: calendar }, { upsert: true })).upsertedCount);

    for (const [priority, targets] of Object.entries(DEMO_POLICIES) as [TicketPriority, (typeof DEMO_POLICIES)["low"]][]) {
      const policy: Omit<SlaPolicyDoc, "_id" | "tenantId" | "priority" | "version"> = {
        ...targets,
        createdBy: null,
        createdAt: SEED_TIME,
      };
      count(
        (await policies.updateOne({ tenantId, priority, version: 1 }, { $setOnInsert: policy }, { upsert: true }))
          .upsertedCount,
      );
    }
  }
  return { inserted, unchanged };
}
