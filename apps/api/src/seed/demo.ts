import type { Db } from "mongodb";
import { PasswordService } from "../auth/password.service";
import { ensureCollections } from "../database/schema";
import { DEMO_USERS, assertUsableDemoPassword, seedDemoIdentities } from "./demo-identities";
import { seedDemoMacros } from "./demo-macros";
import { seedDemoSla } from "./demo-sla";
import { seedSyntheticTickets } from "./synthetic-tickets";

export interface DemoSeedResult {
  users: number;
  tickets: number;
  digest: string;
}

/**
 * Creates collections, validators and indexes, then upserts the demo
 * workspaces, accounts, macros, SLA settings and synthetic tickets. Every
 * step is idempotent, so a second run changes nothing.
 */
export async function runDemoSeed(db: Db, password: string, log: (line: string) => void = () => {}): Promise<DemoSeedResult> {
  await ensureCollections(db);
  const summary = await seedDemoIdentities(db, password, new PasswordService());
  log(`seeded ${summary.tenants} tenants, ${summary.users} users, ${summary.memberships} memberships`);
  log("demo accounts (password = SEED_DEMO_PASSWORD):");
  for (const user of DEMO_USERS) {
    const roles = user.memberships.map((m) => `${m.role}@${m.tenant}`).join(", ");
    log(`  ${user.email.padEnd(38)} ${roles}`);
  }

  const macros = await seedDemoMacros(db);
  log(`seeded starter macros: ${macros.inserted} inserted, ${macros.unchanged} unchanged`);

  const sla = await seedDemoSla(db);
  log(`seeded SLA calendars and policies (version 1): ${sla.inserted} inserted, ${sla.unchanged} unchanged`);

  const tickets = await seedSyntheticTickets(db);
  const perTenant = Object.entries(tickets.perTenant).map(([slug, n]) => `${slug} ${n}`).join(", ");
  log(`seeded ${tickets.tickets} synthetic tickets (${perTenant}), ${tickets.messages} messages, ${tickets.customers} customers`);
  log(`  documents: ${tickets.inserted} inserted, ${tickets.updated} updated, ${tickets.unchanged} unchanged`);
  log(`  digest ${tickets.digest} (matches the database)`);
  return { users: summary.users, tickets: tickets.tickets, digest: tickets.digest };
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/** Hosts named in a MongoDB connection string (`mongodb://` or `mongodb+srv://`). */
export function mongoHosts(uri: string): string[] {
  const match = /^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/.exec(uri);
  const list = match?.[1];
  if (!list) throw new Error("MONGODB_URI is not a mongodb:// or mongodb+srv:// URI");
  return list.split(",").map((host) => {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(host)?.[1];
    if (bracketed) return bracketed;
    return host.replace(/:\d+$/, "").toLowerCase();
  });
}

/**
 * A reset drops the whole database, so it only runs against MongoDB on this
 * machine unless `allowRemote` is given, and never with NODE_ENV=production.
 * Returns the reason a reset is refused, or null.
 */
export function resetRefusal(uri: string, env: { NODE_ENV?: string }, allowRemote: boolean): string | null {
  if (env.NODE_ENV === "production") return "refusing to reset with NODE_ENV=production";
  let hosts: string[];
  try {
    hosts = mongoHosts(uri);
  } catch (error) {
    return (error as Error).message;
  }
  const remote = hosts.filter((host) => !LOOPBACK_HOSTS.has(host));
  if (remote.length > 0 && !allowRemote) {
    return `refusing to reset a database on ${remote.join(", ")}; pass --allow-remote for a demo deployment`;
  }
  return null;
}

/**
 * Drops the database and seeds it again from nothing. The password is checked
 * first, so a refused password never leaves an empty database behind.
 */
export async function resetDemoDatabase(db: Db, password: string, log: (line: string) => void = () => {}): Promise<DemoSeedResult> {
  assertUsableDemoPassword(password);
  await db.dropDatabase();
  log(`dropped database ${db.databaseName}`);
  return runDemoSeed(db, password, log);
}
