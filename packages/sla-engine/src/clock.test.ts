import { describe, expect, it } from "vitest";
import {
  type BusinessCalendar,
  ClockError,
  consumedMsAt,
  pauseClock,
  restartClock,
  resumeClock,
  startClock,
  stopClock,
  targetStatus,
} from "./index";

const cal: BusinessCalendar = {
  timeZone: "UTC",
  weekly: { mon: [{ start: "09:00", end: "17:00" }], tue: [{ start: "09:00", end: "17:00" }] },
  holidays: [],
};
const at = (s: string) => new Date(`2026-11-${s}Z`);

describe("SLA clock", () => {
  it("ignores repeated pauses and resumes", () => {
    const paused = pauseClock(cal, startClock(at("23T09:00:00")), at("23T10:00:00"));
    expect(pauseClock(cal, paused, at("23T11:00:00"))).toBe(paused);
    const running = resumeClock(paused, at("24T09:00:00"));
    expect(resumeClock(running, at("24T10:00:00"))).toBe(running);
    expect(consumedMsAt(cal, running, at("24T09:30:00"))).toBe(90 * 60_000);
  });

  it("refuses changes out of time order", () => {
    const clock = startClock(at("23T10:00:00"));
    expect(() => pauseClock(cal, clock, at("23T09:59:59"))).toThrow(ClockError);
    expect(() => consumedMsAt(cal, clock, at("23T09:00:00"))).toThrow(ClockError);
    const paused = pauseClock(cal, clock, at("23T11:00:00"));
    expect(() => resumeClock(paused, at("23T10:30:00"))).toThrow(ClockError);
  });

  it("a stopped clock can only be restarted", () => {
    const stopped = stopClock(cal, startClock(at("23T09:00:00")), at("23T09:30:00"));
    expect(stopClock(cal, stopped, at("23T12:00:00"))).toBe(stopped);
    expect(() => pauseClock(cal, stopped, at("23T12:00:00"))).toThrow(ClockError);
    expect(() => resumeClock(stopped, at("23T12:00:00"))).toThrow(ClockError);
    expect(restartClock(stopped, at("24T09:00:00"))).toEqual({
      state: "running",
      consumedMs: 30 * 60_000,
      runningSince: at("24T09:00:00"),
    });
  });

  it("stopping a paused clock keeps the consumed time", () => {
    const paused = pauseClock(cal, startClock(at("23T09:00:00")), at("23T09:20:00"));
    expect(stopClock(cal, paused, at("24T12:00:00"))).toMatchObject({ state: "stopped", consumedMs: 20 * 60_000 });
  });

  it("validates the target", () => {
    const clock = startClock(at("23T09:00:00"));
    for (const bad of [0, 1.5, -5, 129_601]) {
      expect(() => targetStatus(cal, clock, bad, at("23T10:00:00"))).toThrow(RangeError);
    }
  });

  it("a target already exceeded before the current stretch has no due time but stays breached", () => {
    let clock = startClock(at("23T09:00:00"));
    clock = pauseClock(cal, clock, at("23T11:00:00"));
    clock = resumeClock(clock, at("24T09:00:00"));
    expect(targetStatus(cal, clock, 60, at("24T09:00:00"))).toMatchObject({ dueAt: null, breached: true, remainingMs: -60 * 60_000 });
  });
});
