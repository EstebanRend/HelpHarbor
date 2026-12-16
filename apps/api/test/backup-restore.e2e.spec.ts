import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { SessionResponseSchema, TicketListResponseSchema } from "@helpharbor/contracts";
import { type Db, MongoClient, ObjectId } from "mongodb";
import { MongoMemoryReplSet } from "mongodb-memory-server";
import request from "supertest";
import { AppModule } from "../src/app.module";
import { PasswordService } from "../src/auth/password.service";
import { APP_CONFIG, loadConfig } from "../src/config/env";
import { configureApp } from "../src/configure-app";
import {
  BACKUP_COLLECTIONS,
  BackupError,
  MANIFEST_FILE,
  backupDatabase,
  digestDatabase,
  restoreDatabase,
  verifyBackup,
} from "../src/database/backup";
import { Collections } from "../src/database/documents";
import { inspectIndexes } from "../src/database/index-check";
import { ensureCollections } from "../src/database/schema";
import { DEMO_USERS, seedDemoIdentities } from "../src/seed/demo-identities";
import { seedDemoMacros } from "../src/seed/demo-macros";
import { seedSyntheticTickets } from "../src/seed/synthetic-tickets";

const PASSWORD = "restore drill passes";

/**
 * Restore drill (D77): back up a seeded database, restore it into a new one,
 * and prove the copy is complete (same digests), usable (indexes, sign-in,
 * queue) and that damaged backups and non-empty targets are refused.
 */
describe("backup and restore drill (MongoDB replica set)", () => {
  let replSet: MongoMemoryReplSet;
  let client: MongoClient;
  let source: Db;
  let dir = "";

  beforeAll(async () => {
    replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
    client = await new MongoClient(replSet.getUri()).connect();
    source = client.db("drill_source");
    await ensureCollections(source);
    await seedDemoIdentities(source, PASSWORD, new PasswordService());
    await seedDemoMacros(source);
    await seedSyntheticTickets(source);
    // A live session that must not survive into the backup.
    const now = new Date();
    const later = new Date(now.getTime() + 3_600_000);
    await source.collection(Collections.sessions).insertOne({
      tokenHash: "f".repeat(64),
      userId: new ObjectId(DEMO_USERS[0]!._id),
      activeTenantId: null,
      csrfToken: "c".repeat(43),
      createdAt: now,
      lastSeenAt: now,
      absoluteExpiresAt: later,
      expiresAt: later,
    });
    dir = await mkdtemp(join(tmpdir(), "hh-backup-"));
  }, 120_000);

  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    await client?.close();
    await replSet?.stop();
  });

  it("backs up every collection but sessions, restores it unchanged and the copy serves the API", async () => {
    const before = await digestDatabase(source);
    const manifest = await backupDatabase(source, dir);
    expect(manifest.collections.map((c) => c.name)).toEqual(BACKUP_COLLECTIONS);
    expect(manifest.collections.map((c) => c.name)).not.toContain(Collections.sessions);
    expect(manifest.excluded).toEqual([Collections.sessions]);
    for (const entry of manifest.collections) expect(entry).toMatchObject(before[entry.name]!);
    expect(manifest.collections.find((c) => c.name === Collections.tickets)?.count).toBe(400);
    expect((await verifyBackup(dir)).problems).toEqual([]);

    const target = client.db("drill_restored");
    const summary = await restoreDatabase(target, dir);
    expect(summary.documents).toBe(manifest.collections.reduce((sum, c) => sum + c.count, 0));
    expect(await digestDatabase(target)).toEqual(before);
    expect(await target.collection(Collections.sessions).countDocuments()).toBe(0);
    expect((await inspectIndexes(target)).problems).toEqual([]);

    // The restored database is a working HelpHarbor: sign in and read the queue.
    const config = loadConfig({
      NODE_ENV: "test",
      MONGODB_URI: replSet.getUri("drill_restored"),
      REDIS_URL: "redis://localhost:6379",
    });
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(config)
      .compile();
    const app: INestApplication = configureApp(moduleRef.createNestApplication(), config);
    await app.init();
    try {
      const agent = request.agent(app.getHttpServer());
      const login = await agent
        .post("/api/v1/auth/login")
        .send({ email: "ana.agent@acme-cloud.example", password: PASSWORD })
        .expect(200);
      expect(SessionResponseSchema.parse(login.body).activeTenant?.tenant.slug).toBe("acme-cloud");
      const queue = await agent.get("/api/v1/tickets?view=all").expect(200);
      expect(TicketListResponseSchema.parse(queue.body).tickets.length).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  }, 120_000);

  it("refuses to restore into a database that already holds data", async () => {
    await backupDatabase(source, dir);
    await expect(restoreDatabase(source, dir)).rejects.toThrow(/not empty/);
    const partial = client.db("drill_partial");
    await partial.collection(Collections.macros).insertOne({ leftover: true });
    await expect(restoreDatabase(partial, dir)).rejects.toThrow(/not empty \(macros/);
  }, 60_000);

  it("refuses a tampered, truncated or incomplete backup before writing anything", async () => {
    await backupDatabase(source, dir);
    const ticketsFile = join(dir, "tickets.ejson.jsonl");
    const original = await readFile(ticketsFile, "utf8");

    await writeFile(ticketsFile, original.replace('"priority":"low"', '"priority":"urgent"'));
    const tampered = await verifyBackup(dir);
    expect(tampered.problems).toEqual([{ kind: "digest_mismatch", collection: Collections.tickets }]);
    const target = client.db("drill_tampered");
    const error = await restoreDatabase(target, dir).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BackupError);
    expect((error as BackupError).problems).toEqual(tampered.problems);
    expect(await target.collection(Collections.tickets).countDocuments()).toBe(0);

    await writeFile(ticketsFile, original.slice(0, original.length / 2));
    expect((await verifyBackup(dir)).problems).toEqual([{ kind: "digest_mismatch", collection: Collections.tickets }]);

    await rm(ticketsFile);
    expect((await verifyBackup(dir)).problems).toEqual([{ kind: "missing_file", collection: Collections.tickets }]);

    await rm(join(dir, MANIFEST_FILE));
    await expect(verifyBackup(dir)).rejects.toThrow(/manifest/);
  }, 60_000);

  it("refuses a manifest that names files outside the HelpHarbor collections", async () => {
    await backupDatabase(source, dir);
    const manifest = JSON.parse(await readFile(join(dir, MANIFEST_FILE), "utf8"));
    manifest.collections.push({ name: "../../etc", file: "../../etc/passwd", count: 1, sha256: "0".repeat(64) });
    await writeFile(join(dir, MANIFEST_FILE), JSON.stringify(manifest));
    expect((await verifyBackup(dir)).problems).toEqual([{ kind: "unknown_collection", collection: "../../etc" }]);
  }, 60_000);
});
