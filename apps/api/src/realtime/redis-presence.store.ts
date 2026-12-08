import type { PresenceViewer } from "@helpharbor/contracts";
import type { Redis } from "ioredis";
import { type PresenceEntry, type PresenceStore, mergePresence, parsePresenceEntry } from "./presence";

export const PRESENCE_KEY_PREFIX = "helpharbor:presence:";

export function presenceKey(tenantId: string, ticketId: string): string {
  return `${PRESENCE_KEY_PREFIX}${tenantId}:${ticketId}`;
}

/**
 * Adds or renews one socket's entry in a single step, so two heartbeats from
 * different instances cannot both report a change or lose `since`.
 * ARGV: socketId, userId, displayName, activity, expiresAt, now, key TTL in ms.
 * Returns 1 when other viewers would see a difference.
 */
const UPSERT_SCRIPT = `
local now = tonumber(ARGV[6])
local since = now
local changed = 1
local previous = redis.call('HGET', KEYS[1], ARGV[1])
if previous then
  local ok, entry = pcall(cjson.decode, previous)
  if ok and type(entry) == 'table' and entry.activity == ARGV[4]
     and tonumber(entry.expiresAt) and tonumber(entry.expiresAt) > now and tonumber(entry.since) then
    since = tonumber(entry.since)
    changed = 0
  end
end
redis.call('HSET', KEYS[1], ARGV[1], cjson.encode({
  userId = ARGV[2], displayName = ARGV[3], activity = ARGV[4], since = since, expiresAt = tonumber(ARGV[5])
}))
redis.call('PEXPIRE', KEYS[1], ARGV[7])
return changed
`;

/**
 * Deletes expired or unreadable entries and returns the rest as a flat
 * field/value list. Done in one script so a heartbeat that renews an entry
 * between the read and the delete is never thrown away.
 * ARGV: now.
 */
const READ_SCRIPT = `
local now = tonumber(ARGV[1])
local all = redis.call('HGETALL', KEYS[1])
local live = {}
for i = 1, #all, 2 do
  local ok, entry = pcall(cjson.decode, all[i + 1])
  if ok and type(entry) == 'table' and tonumber(entry.expiresAt) and tonumber(entry.expiresAt) > now then
    live[#live + 1] = all[i]
    live[#live + 1] = all[i + 1]
  else
    redis.call('HDEL', KEYS[1], all[i])
  end
end
return live
`;

/**
 * Presence shared by every API instance: one Redis hash per ticket, one field
 * per socket. Entries expire `ttl` after the last heartbeat (checked on read,
 * because Redis 7.0 has no per-field expiry); the whole hash expires after two
 * TTLs without any heartbeat, so tickets whose instances crashed clean up too.
 */
export class RedisPresenceStore implements PresenceStore {
  constructor(
    private readonly redis: Redis,
    private readonly ttlMs: number,
  ) {}

  async upsert(tenantId: string, ticketId: string, socketId: string, entry: Omit<PresenceEntry, "since">, now: number): Promise<boolean> {
    const changed = await this.redis.eval(
      UPSERT_SCRIPT,
      1,
      presenceKey(tenantId, ticketId),
      socketId,
      entry.userId,
      entry.displayName,
      entry.activity,
      String(entry.expiresAt),
      String(now),
      String(this.ttlMs * 2),
    );
    return changed === 1;
  }

  async remove(tenantId: string, ticketId: string, socketId: string): Promise<boolean> {
    return (await this.redis.hdel(presenceKey(tenantId, ticketId), socketId)) === 1;
  }

  async viewers(tenantId: string, ticketId: string, now: number): Promise<PresenceViewer[]> {
    const flat = (await this.redis.eval(READ_SCRIPT, 1, presenceKey(tenantId, ticketId), String(now))) as string[];
    const entries: Array<[string, PresenceEntry]> = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const entry = parsePresenceEntry(flat[i + 1] as string);
      if (entry) entries.push([flat[i] as string, entry]);
    }
    return mergePresence(entries, now).viewers;
  }

  async close(): Promise<void> {
    // The connection belongs to the gateway, which closes it.
  }
}
