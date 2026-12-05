import { describe, expect, it } from "vitest";
import golden from "../fixtures/golden.json";
import {
  addBusinessMinutes,
  type BusinessCalendar,
  businessMsBetween,
  pauseClock,
  restartClock,
  resumeClock,
  type SlaClock,
  startClock,
  stopClock,
  targetStatus,
} from "./index";

const calendars = golden.calendars as Record<string, BusinessCalendar>;
const calendar = (name: string): BusinessCalendar => {
  const found = calendars[name];
  if (!found) throw new Error(`unknown fixture calendar ${name}`);
  return found;
};
const iso = (d: Date | null) => (d ? d.toISOString().replace(".000Z", "Z") : null);

describe("golden: addBusinessMinutes", () => {
  it.each(golden.add.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(iso(addBusinessMinutes(calendar(c.calendar), new Date(c.start), c.minutes))).toBe(c.expected);
  });
});

describe("golden: business minutes between two instants", () => {
  it.each(golden.between.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const ms = businessMsBetween(calendar(c.calendar), Date.parse(c.from), Date.parse(c.to));
    expect(ms / 60_000).toBe(c.expectedMinutes);
  });
});

describe("golden: clock with pause, resume and stop", () => {
  it.each(golden.clock.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    const cal = calendar(c.calendar);
    let clock: SlaClock | null = null;
    for (const step of c.steps) {
      const at = new Date(step.at);
      if (step.op === "start") clock = startClock(at);
      else if (!clock) throw new Error("fixture must start the clock first");
      else if (step.op === "pause") clock = pauseClock(cal, clock, at);
      else if (step.op === "resume") clock = resumeClock(clock, at);
      else if (step.op === "stop") clock = stopClock(cal, clock, at);
      else if (step.op === "restart") clock = restartClock(clock, at);
      else throw new Error(`unknown op ${step.op}`);
    }
    const status = targetStatus(cal, clock!, c.targetMinutes, new Date(c.at));
    expect({
      state: status.state,
      consumedMinutes: status.consumedMs / 60_000,
      remainingMinutes: status.remainingMs / 60_000,
      dueAt: iso(status.dueAt),
      breached: status.breached,
    }).toEqual(c.expected);
  });
});
