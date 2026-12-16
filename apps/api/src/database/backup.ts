import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BSON, type Db, type Document } from "mongodb";
import { Collections } from "./documents";
import { ensureCollections } from "./schema";

/**
 * Logical backups of the HelpHarbor database: one canonical Extended JSON
 * line per document, sorted by `_id`, one file per collection, plus a
 * manifest with counts and SHA-256 digests. Canonical EJSON keeps every BSON
 * type (ObjectId, Date, Long, Binary) so a restore writes back the same
 * documents byte for byte, and the same digest can be recomputed from a live
 * database to prove it.
 *
 * Production backups are the database provider's snapshots (Atlas); this
 * format is what the restore drill uses, what local and staging data can be
 * moved with, and a provider-independent second copy.
 */

export const BACKUP_FORMAT = "helpharbor-backup/1";
export const MANIFEST_FILE = "manifest.json";

/**
 * Sessions are left out: they are credentials (hashed bearer tokens), and a
 * restore should make everyone sign in again rather than revive old logins.
 */
export const EXCLUDED_COLLECTIONS: readonly string[] = [Collections.sessions];

export const BACKUP_COLLECTIONS: readonly string[] = Object.values(Collections)
  .filter((name) => !EXCLUDED_COLLECTIONS.includes(name))
  .sort();

export interface BackupCollectionEntry {
  name: string;
  file: string;
  count: number;
  sha256: string;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  createdAt: string;
  database: string;
  excluded: string[];
  collections: BackupCollectionEntry[];
}

export type BackupProblem =
  | { kind: "format"; detail: string }
  | { kind: "missing_file"; collection: string }
  | { kind: "digest_mismatch"; collection: string }
  | { kind: "count_mismatch"; collection: string; expected: number; actual: number }
  | { kind: "unknown_collection"; collection: string };

export class BackupError extends Error {
  constructor(
    message: string,
    readonly problems: BackupProblem[] = [],
  ) {
    super(message);
    this.name = "BackupError";
  }
}

const toLine = (doc: Document) => BSON.EJSON.stringify(doc, { relaxed: false });
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

async function collectionLines(db: Db, name: string): Promise<string[]> {
  const lines: string[] = [];
  for await (const doc of db.collection(name).find({}, { sort: { _id: 1 } })) lines.push(toLine(doc));
  return lines;
}

const serialize = (lines: string[]) => (lines.length === 0 ? "" : `${lines.join("\n")}\n`);

/**
 * SHA-256 and count per backed-up collection, over exactly the bytes a backup
 * would write. Equal digests before backup and after restore mean every
 * document came back unchanged.
 */
export async function digestDatabase(db: Db): Promise<Record<string, { count: number; sha256: string }>> {
  const result: Record<string, { count: number; sha256: string }> = {};
  for (const name of BACKUP_COLLECTIONS) {
    const lines = await collectionLines(db, name);
    result[name] = { count: lines.length, sha256: sha256(serialize(lines)) };
  }
  return result;
}

/** Writes a backup of every collection except sessions into `dir` (created if needed). */
export async function backupDatabase(db: Db, dir: string, now = new Date()): Promise<BackupManifest> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const collections: BackupCollectionEntry[] = [];
  for (const name of BACKUP_COLLECTIONS) {
    const body = serialize(await collectionLines(db, name));
    const file = `${name}.ejson.jsonl`;
    await writeFile(join(dir, file), body, { mode: 0o600 });
    collections.push({ name, file, count: body === "" ? 0 : body.split("\n").length - 1, sha256: sha256(body) });
  }
  const manifest: BackupManifest = {
    format: BACKUP_FORMAT,
    createdAt: now.toISOString(),
    database: db.databaseName,
    excluded: [...EXCLUDED_COLLECTIONS],
    collections,
  };
  // Written last: a backup without a manifest is visibly incomplete.
  await writeFile(join(dir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  return manifest;
}

async function readManifest(dir: string): Promise<BackupManifest> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(join(dir, MANIFEST_FILE), "utf8"));
  } catch {
    throw new BackupError(`no readable ${MANIFEST_FILE} in the backup directory`, [
      { kind: "format", detail: "manifest missing or not JSON" },
    ]);
  }
  const manifest = parsed as Partial<BackupManifest>;
  if (manifest.format !== BACKUP_FORMAT || !Array.isArray(manifest.collections)) {
    throw new BackupError(`not a ${BACKUP_FORMAT} backup`, [{ kind: "format", detail: "unknown format" }]);
  }
  return manifest as BackupManifest;
}

/** Re-hashes every file against the manifest; an empty list means the backup is intact. */
export async function verifyBackup(dir: string): Promise<{ manifest: BackupManifest; problems: BackupProblem[] }> {
  const manifest = await readManifest(dir);
  const problems: BackupProblem[] = [];
  const present = new Set(await readdir(dir));
  for (const entry of manifest.collections) {
    if (!BACKUP_COLLECTIONS.includes(entry.name) || entry.file !== `${entry.name}.ejson.jsonl`) {
      problems.push({ kind: "unknown_collection", collection: String(entry.name) });
      continue;
    }
    if (!present.has(entry.file)) {
      problems.push({ kind: "missing_file", collection: entry.name });
      continue;
    }
    const body = await readFile(join(dir, entry.file));
    if (sha256(body) !== entry.sha256) problems.push({ kind: "digest_mismatch", collection: entry.name });
  }
  return { manifest, problems };
}

export interface RestoreSummary {
  collections: number;
  documents: number;
}

/**
 * Restores a verified backup into an empty database: collections, validators
 * and indexes first (so restored documents are validated as they are
 * written), then the documents in `_id` order, then a digest comparison
 * against the manifest. Refuses a tampered backup and a database that
 * already holds data — a restore never merges into live data.
 */
export async function restoreDatabase(db: Db, dir: string, batchSize = 1000): Promise<RestoreSummary> {
  const { manifest, problems } = await verifyBackup(dir);
  if (problems.length > 0) throw new BackupError("the backup does not match its manifest", problems);

  await ensureCollections(db);
  for (const name of Object.values(Collections)) {
    if ((await db.collection(name).estimatedDocumentCount()) > 0) {
      throw new BackupError(`the target database is not empty (${name} has documents); restore into a new database`);
    }
  }

  let documents = 0;
  for (const entry of manifest.collections) {
    const body = await readFile(join(dir, entry.file), "utf8");
    const lines = body === "" ? [] : body.slice(0, -1).split("\n");
    for (let i = 0; i < lines.length; i += batchSize) {
      const batch = lines.slice(i, i + batchSize).map((line) => BSON.EJSON.parse(line, { relaxed: false }) as Document);
      await db.collection(entry.name).insertMany(batch, { ordered: true });
    }
    documents += lines.length;
  }

  const restored = await digestDatabase(db);
  const mismatches: BackupProblem[] = manifest.collections.flatMap((entry): BackupProblem[] => {
    const actual = restored[entry.name];
    if (!actual) return [{ kind: "unknown_collection", collection: entry.name }];
    if (actual.count !== entry.count) {
      return [{ kind: "count_mismatch", collection: entry.name, expected: entry.count, actual: actual.count }];
    }
    return actual.sha256 === entry.sha256 ? [] : [{ kind: "digest_mismatch", collection: entry.name }];
  });
  if (mismatches.length > 0) throw new BackupError("restored data differs from the backup", mismatches);
  return { collections: manifest.collections.length, documents };
}

export function describeBackupProblem(problem: BackupProblem): string {
  switch (problem.kind) {
    case "format":
      return `format: ${problem.detail}`;
    case "missing_file":
      return `${problem.collection}: file missing`;
    case "digest_mismatch":
      return `${problem.collection}: SHA-256 differs from the manifest`;
    case "count_mismatch":
      return `${problem.collection}: expected ${problem.expected} documents, found ${problem.actual}`;
    case "unknown_collection":
      return `${problem.collection}: not a HelpHarbor collection`;
  }
}
