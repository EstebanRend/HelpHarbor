import type { PresenceActivity, PresenceViewer } from "@helpharbor/contracts";

/** Ids remembered to drop repeated deliveries; far more than a console sees between refreshes. */
export const DEDUPE_MEMORY = 500;
/** Events arriving within this window cause one refresh. */
export const REFRESH_DELAY_MS = 400;

/**
 * Live events are delivered at least once, so the same `eventId` can arrive
 * twice (after an API instance crashed mid-publish). `seen` answers true for
 * an id it was given before; the oldest ids are forgotten past `limit`.
 */
export class EventDeduper {
  private readonly ids = new Set<string>();

  constructor(private readonly limit = DEDUPE_MEMORY) {}

  seen(eventId: string): boolean {
    if (this.ids.has(eventId)) return true;
    this.ids.add(eventId);
    if (this.ids.size > this.limit) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return false;
  }
}

export interface RefreshScheduler {
  /** A change arrived: refresh soon, once for a burst, and not while the tab is hidden. */
  request(): void;
  /** The tab became visible again: refresh if something changed meanwhile. */
  visible(): void;
  cancel(): void;
}

/**
 * Collapses bursts of change notices into one page refresh. A hidden tab
 * only remembers that it is behind and refreshes when it is shown again.
 */
export function createRefreshScheduler(options: {
  refresh: () => void;
  isHidden: () => boolean;
  delayMs?: number;
}): RefreshScheduler {
  const delay = options.delayMs ?? REFRESH_DELAY_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let behind = false;

  const fire = () => {
    timer = null;
    if (options.isHidden()) {
      behind = true;
      return;
    }
    behind = false;
    options.refresh();
  };

  return {
    request() {
      if (timer === null) timer = setTimeout(fire, delay);
    },
    visible() {
      if (behind && timer === null) fire();
    },
    cancel() {
      if (timer !== null) clearTimeout(timer);
      timer = null;
    },
  };
}

/** What the composer reports: a non-empty draft counts as replying. */
export function composerActivity(draft: string): PresenceActivity {
  return draft.trim() === "" ? "viewing" : "replying";
}

/** "Ana", "Ana and Luis", "Ana, Luis and Marta", "Ana, Luis and 2 others". */
export function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length <= 3) return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} others`;
}

export interface PresenceBannerText {
  /** Teammates with a draft open on this ticket: the collision warning. */
  replying: string | null;
  /** Teammates only looking at it. */
  viewing: string | null;
}

/** Banner lines for the other people on a ticket; the signed-in user (any of their tabs) is left out. */
export function presenceBanner(viewers: readonly PresenceViewer[], selfUserId: string): PresenceBannerText {
  const others = viewers.filter((v) => v.userId !== selfUserId);
  const replying = others.filter((v) => v.activity === "replying").map((v) => v.displayName);
  const viewing = others.filter((v) => v.activity === "viewing").map((v) => v.displayName);
  return {
    replying:
      replying.length === 0
        ? null
        : `${listNames(replying)} ${replying.length === 1 ? "is" : "are"} replying to this ticket. Check before you send so customers don't get two answers.`,
    viewing: viewing.length === 0 ? null : `Also viewing: ${listNames(viewing)}.`,
  };
}

/**
 * The composer sends with the ticket version it started the draft on. When
 * the page has refreshed to a newer version meanwhile, the agent is told
 * before the server refuses the stale reply.
 */
export function draftBehind(draftVersion: number | null, currentVersion: number): boolean {
  return draftVersion !== null && currentVersion > draftVersion;
}
