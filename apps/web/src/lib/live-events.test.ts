import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PresenceViewer } from "@helpharbor/contracts";
import {
  composerActivity,
  createRefreshScheduler,
  draftBehind,
  EventDeduper,
  listNames,
  presenceBanner,
} from "./live-events";

const viewer = (userId: string, displayName: string, activity: PresenceViewer["activity"]): PresenceViewer => ({
  userId: userId.padStart(24, "0"),
  displayName,
  activity,
  since: "2026-12-08T10:00:00.000Z",
});

describe("EventDeduper", () => {
  it("drops a repeated event id", () => {
    const dedupe = new EventDeduper();
    expect(dedupe.seen("a")).toBe(false);
    expect(dedupe.seen("b")).toBe(false);
    expect(dedupe.seen("a")).toBe(true);
    expect(dedupe.seen("b")).toBe(true);
  });

  it("forgets the oldest ids past its limit", () => {
    const dedupe = new EventDeduper(2);
    dedupe.seen("a");
    dedupe.seen("b");
    dedupe.seen("c");
    expect(dedupe.seen("c")).toBe(true);
    expect(dedupe.seen("a")).toBe(false);
  });
});

describe("createRefreshScheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("refreshes once for a burst of events", () => {
    const refresh = vi.fn();
    const scheduler = createRefreshScheduler({ refresh, isHidden: () => false, delayMs: 400 });
    scheduler.request();
    scheduler.request();
    vi.advanceTimersByTime(399);
    scheduler.request();
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    scheduler.request();
    vi.advanceTimersByTime(400);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("waits for a hidden tab to be shown, then refreshes once", () => {
    const refresh = vi.fn();
    let hidden = true;
    const scheduler = createRefreshScheduler({ refresh, isHidden: () => hidden, delayMs: 400 });
    scheduler.request();
    vi.advanceTimersByTime(1000);
    expect(refresh).not.toHaveBeenCalled();
    hidden = false;
    scheduler.visible();
    scheduler.visible();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does nothing on show when nothing changed, and nothing after cancel", () => {
    const refresh = vi.fn();
    const scheduler = createRefreshScheduler({ refresh, isHidden: () => false, delayMs: 400 });
    scheduler.visible();
    scheduler.request();
    scheduler.cancel();
    vi.advanceTimersByTime(1000);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("presence banner", () => {
  const self = "1";

  it("leaves the signed-in user out", () => {
    expect(presenceBanner([viewer(self, "Marta Ruiz", "replying")], self.padStart(24, "0"))).toEqual({
      replying: null,
      viewing: null,
    });
  });

  it("warns about teammates replying and lists those viewing", () => {
    const banner = presenceBanner(
      [viewer("2", "Ana Gómez", "replying"), viewer(self, "Marta Ruiz", "viewing"), viewer("3", "Luis Ortega", "viewing")],
      self.padStart(24, "0"),
    );
    expect(banner.replying).toBe(
      "Ana Gómez is replying to this ticket. Check before you send so customers don't get two answers.",
    );
    expect(banner.viewing).toBe("Also viewing: Luis Ortega.");
  });

  it("uses the plural for several people replying", () => {
    const banner = presenceBanner([viewer("2", "Ana", "replying"), viewer("3", "Luis", "replying")], "x");
    expect(banner.replying?.startsWith("Ana and Luis are replying")).toBe(true);
  });

  it("joins names readably", () => {
    expect(listNames([])).toBe("");
    expect(listNames(["Ana"])).toBe("Ana");
    expect(listNames(["Ana", "Luis", "Marta"])).toBe("Ana, Luis and Marta");
    expect(listNames(["Ana", "Luis", "Marta", "Kenji"])).toBe("Ana, Luis and 2 others");
  });
});

describe("composer activity and draft version", () => {
  it("counts only a non-blank draft as replying", () => {
    expect(composerActivity("")).toBe("viewing");
    expect(composerActivity("  \n")).toBe("viewing");
    expect(composerActivity("Hi Noor")).toBe("replying");
  });

  it("flags a draft started on an older version", () => {
    expect(draftBehind(null, 4)).toBe(false);
    expect(draftBehind(4, 4)).toBe(false);
    expect(draftBehind(3, 4)).toBe(true);
  });
});
