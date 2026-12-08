import type { PresenceActivity, PresenceViewer } from "@helpharbor/contracts";

/** Presence of one socket on one ticket. A person with two tabs has two entries. */
export interface PresenceEntry {
  userId: string;
  displayName: string;
  activity: PresenceActivity;
  /** Epoch ms when this socket started its current activity. */
  since: number;
  /** Epoch ms after which the entry counts as gone unless a heartbeat renews it. */
  expiresAt: number;
}

/** Where presence lives: one ticket is identified by tenant and ticket id, one entry by socket id. */
export interface PresenceStore {
  /**
   * Adds or renews a socket's entry. `since` is kept while the activity stays
   * the same. Returns true when other people would see a difference (new
   * entry or changed activity), so heartbeats that only renew stay quiet.
   */
  upsert(tenantId: string, ticketId: string, socketId: string, entry: Omit<PresenceEntry, "since">, now: number): Promise<boolean>;
  /** Removes a socket's entry; true when there was one. */
  remove(tenantId: string, ticketId: string, socketId: string): Promise<boolean>;
  /** Live viewers of a ticket; expired entries are dropped on the way. */
  viewers(tenantId: string, ticketId: string, now: number): Promise<PresenceViewer[]>;
  close(): Promise<void>;
}

/**
 * Collapses socket entries into one viewer per person: "replying" wins over
 * "viewing" (any tab with an open composer counts), and `since` is the
 * earliest start of that activity. Expired entries are returned separately so
 * the store can delete them.
 */
export function mergePresence(
  entries: ReadonlyArray<readonly [socketId: string, entry: PresenceEntry]>,
  now: number,
): { viewers: PresenceViewer[]; expired: string[] } {
  const expired: string[] = [];
  const byUser = new Map<string, PresenceEntry>();
  for (const [socketId, entry] of entries) {
    if (entry.expiresAt <= now) {
      expired.push(socketId);
      continue;
    }
    const current = byUser.get(entry.userId);
    if (!current || rank(entry) > rank(current) || (rank(entry) === rank(current) && entry.since < current.since)) {
      byUser.set(entry.userId, entry);
    }
  }
  const viewers = [...byUser.values()]
    .sort((a, b) => a.displayName.localeCompare(b.displayName) || a.userId.localeCompare(b.userId))
    .map((e) => ({ userId: e.userId, displayName: e.displayName, activity: e.activity, since: new Date(e.since).toISOString() }));
  return { viewers, expired: expired.sort() };
}

function rank(entry: PresenceEntry): number {
  return entry.activity === "replying" ? 1 : 0;
}

/** Reads a stored entry, or null when it is not one this version wrote. */
export function parsePresenceEntry(raw: string): PresenceEntry | null {
  try {
    const value = JSON.parse(raw) as Partial<PresenceEntry>;
    if (
      typeof value.userId === "string" &&
      typeof value.displayName === "string" &&
      (value.activity === "viewing" || value.activity === "replying") &&
      typeof value.since === "number" &&
      typeof value.expiresAt === "number"
    ) {
      return value as PresenceEntry;
    }
  } catch {
    // fall through
  }
  return null;
}

/** True when other viewers would notice the change from `previous` to `next`. */
export function isVisibleChange(previous: PresenceEntry | null, next: Pick<PresenceEntry, "activity">, now: number): boolean {
  return !previous || previous.expiresAt <= now || previous.activity !== next.activity;
}

/** Single-instance store, used under test and when `REALTIME_REDIS=false`. */
export class MemoryPresenceStore implements PresenceStore {
  private readonly tickets = new Map<string, Map<string, PresenceEntry>>();

  async upsert(tenantId: string, ticketId: string, socketId: string, entry: Omit<PresenceEntry, "since">, now: number): Promise<boolean> {
    const key = `${tenantId}:${ticketId}`;
    const sockets = this.tickets.get(key) ?? new Map<string, PresenceEntry>();
    this.tickets.set(key, sockets);
    const previous = sockets.get(socketId) ?? null;
    const changed = isVisibleChange(previous, entry, now);
    sockets.set(socketId, { ...entry, since: changed ? now : (previous?.since ?? now) });
    return changed;
  }

  async remove(tenantId: string, ticketId: string, socketId: string): Promise<boolean> {
    const key = `${tenantId}:${ticketId}`;
    const sockets = this.tickets.get(key);
    const removed = sockets?.delete(socketId) ?? false;
    if (sockets?.size === 0) this.tickets.delete(key);
    return removed;
  }

  async viewers(tenantId: string, ticketId: string, now: number): Promise<PresenceViewer[]> {
    const key = `${tenantId}:${ticketId}`;
    const sockets = this.tickets.get(key);
    if (!sockets) return [];
    const { viewers, expired } = mergePresence([...sockets.entries()], now);
    for (const socketId of expired) sockets.delete(socketId);
    if (sockets.size === 0) this.tickets.delete(key);
    return viewers;
  }

  async close(): Promise<void> {
    this.tickets.clear();
  }
}
