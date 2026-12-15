import {
  type DayMetrics,
  type ReportEvent,
  dailyMetrics,
  datesBetween,
  dayBounds,
  durationStats,
  localDay,
  mergeSorted,
  metricDifferences,
  metricsDigest,
  nearestRank,
  shiftDate,
  ticketFacts,
} from "./sla-metrics";

const MADRID = "Europe/Madrid";
const at = (iso: string) => new Date(iso);
const ev = (ticketId: string, type: ReportEvent["type"], iso: string, to?: string): ReportEvent => ({ ticketId, type, at: at(iso), to });

/**
 * Event-log fixture around the end of summer time in Madrid (2026-10-25,
 * 03:00 CEST → 02:00 CET, so that local day lasts 25 hours). Expected values
 * below were worked out by hand from the definitions, not by running the code.
 */
const LOG: ReportEvent[] = [
  // T1: received Sat 24 10:00 CEST, answered 30 min later, solved Sun 25 23:30 CET, solved again after a reopen on the 26th.
  ev("t1", "ticket.created", "2026-10-24T08:00:00Z"),
  ev("t1", "message.sent", "2026-10-24T08:30:00Z"),
  ev("t1", "note.added", "2026-10-24T08:10:00Z"),
  ev("t1", "ticket.status_changed", "2026-10-25T22:30:00Z", "solved"),
  ev("t1", "ticket.status_changed", "2026-10-26T08:00:00Z", "open"),
  ev("t1", "ticket.status_changed", "2026-10-26T09:00:00Z", "solved"),
  // T2: received Fri 23 23:30 (before the period), first-response target missed at 07:00, answered at 09:00, answered again later.
  ev("t2", "ticket.created", "2026-10-23T21:30:00Z"),
  ev("t2", "sla.breached", "2026-10-24T05:00:00Z", "firstResponse"),
  ev("t2", "message.sent", "2026-10-24T07:00:00Z"),
  ev("t2", "message.sent", "2026-10-24T09:00:00Z"),
  // T3: received Sun 25 23:59 CET, answered a minute later — on Monday 26; resolution missed on the 26th.
  ev("t3", "ticket.created", "2026-10-25T22:59:00Z"),
  ev("t3", "message.sent", "2026-10-25T23:00:00Z"),
  ev("t3", "sla.breached", "2026-10-25T23:30:00Z", "resolution"),
  // T4: received Sun 25 00:30 CEST, set to pending, first response missed at 02:30 CEST, never answered.
  ev("t4", "ticket.created", "2026-10-24T22:30:00Z"),
  ev("t4", "ticket.status_changed", "2026-10-24T23:00:00Z", "pending_customer"),
  ev("t4", "sla.breached", "2026-10-25T00:30:00Z", "firstResponse"),
  // T5: after the period.
  ev("t5", "ticket.created", "2026-10-27T09:00:00Z"),
  ev("t5", "message.sent", "2026-10-27T09:10:00Z"),
  // T6: a reply without a received event (no start, so no duration).
  ev("t6", "message.sent", "2026-10-24T12:00:00Z"),
  // T7: the reply's clock is a minute behind the receipt: counted as 0 s, never negative.
  ev("t7", "ticket.created", "2026-10-26T10:00:00Z"),
  ev("t7", "message.sent", "2026-10-26T09:59:00Z"),
  // Unknown breach target: ignored.
  ev("t7", "sla.breached", "2026-10-26T11:00:00Z", "somethingElse"),
];

const EXPECTED: DayMetrics[] = [
  { date: "2026-10-24", ticketsCreated: 1, firstResponseSecs: [1_800, 34_200], resolutionSecs: [], breaches: { firstResponse: 1, resolution: 0 } },
  { date: "2026-10-25", ticketsCreated: 2, firstResponseSecs: [], resolutionSecs: [138_600], breaches: { firstResponse: 1, resolution: 0 } },
  { date: "2026-10-26", ticketsCreated: 1, firstResponseSecs: [0, 60], resolutionSecs: [], breaches: { firstResponse: 0, resolution: 1 } },
];

describe("SLA report metrics", () => {
  it("reconciles with the hand-worked event-log fixture across a 25-hour day", () => {
    expect(dailyMetrics(ticketFacts(LOG).values(), MADRID, "2026-10-24", "2026-10-26")).toEqual(EXPECTED);
  });

  it("does not depend on the order of the log", () => {
    const shuffled = [...LOG].reverse();
    expect(dailyMetrics(ticketFacts(shuffled).values(), MADRID, "2026-10-24", "2026-10-26")).toEqual(EXPECTED);
  });

  it("gives every day of a period, empty days included", () => {
    const days = dailyMetrics(ticketFacts(LOG).values(), MADRID, "2026-10-20", "2026-10-21");
    expect(days.map((d) => [d.date, d.ticketsCreated, d.firstResponseSecs.length])).toEqual([
      ["2026-10-20", 0, 0],
      ["2026-10-21", 0, 0],
    ]);
  });

  it("splits days at local midnight, 23 or 25 hours long on clock-change days", () => {
    const hours = (date: string) => {
      const { start, end } = dayBounds(MADRID, date);
      return (end.getTime() - start.getTime()) / 3_600_000;
    };
    expect(hours("2026-10-25")).toBe(25);
    expect(hours("2026-03-29")).toBe(23);
    expect(hours("2026-10-24")).toBe(24);
    expect(dayBounds(MADRID, "2026-10-26").start.toISOString()).toBe("2026-10-25T23:00:00.000Z");
    expect(localDay(MADRID, at("2026-10-25T22:59:59Z"))).toBe("2026-10-25");
    expect(localDay(MADRID, at("2026-10-25T23:00:00Z"))).toBe("2026-10-26");
    expect(localDay("America/Bogota", at("2026-10-25T04:59:59Z"))).toBe("2026-10-24");
  });

  it("walks dates across month and leap-year ends", () => {
    expect(datesBetween("2028-02-28", "2028-03-01")).toEqual(["2028-02-28", "2028-02-29", "2028-03-01"]);
    expect(shiftDate("2027-01-01", -1)).toBe("2026-12-31");
    expect(() => datesBetween("2026-02-30", "2026-03-01")).toThrow(RangeError);
  });

  it("uses nearest-rank percentiles and minutes with one decimal", () => {
    const ten = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(nearestRank(ten, 0.5)).toBe(5);
    expect(nearestRank(ten, 0.9)).toBe(9);
    expect(nearestRank([7], 0.9)).toBe(7);
    expect(nearestRank([], 0.5)).toBeNull();
    expect(durationStats([1_800, 34_200])).toEqual({ count: 2, medianMins: 30, p90Mins: 570 });
    expect(durationStats([100])).toEqual({ count: 1, medianMins: 1.7, p90Mins: 1.7 });
    expect(durationStats([])).toEqual({ count: 0, medianMins: null, p90Mins: null });
    expect(mergeSorted([[5, 9], [1, 7]])).toEqual([1, 5, 7, 9]);
  });

  it("names the fields that differ and digests equal metrics equally", () => {
    const [day] = EXPECTED;
    const changed = { ...day!, firstResponseSecs: [1_800], breaches: { firstResponse: 1, resolution: 2 } };
    expect(metricDifferences(day!, day!)).toEqual([]);
    expect(metricDifferences(day!, changed)).toEqual(["firstResponse", "breaches.resolution"]);
    expect(metricsDigest(day!)).toBe(metricsDigest(structuredClone(day!)));
    expect(metricsDigest(day!)).not.toBe(metricsDigest(changed));
  });
});
