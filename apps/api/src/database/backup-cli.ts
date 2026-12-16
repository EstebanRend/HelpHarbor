import { resolve } from "node:path";
import { MongoClient } from "mongodb";
import { BackupError, backupDatabase, describeBackupProblem, restoreDatabase, verifyBackup } from "./backup";

/*
 * Usage (after `pnpm build`, or inside the API container):
 *   node dist/database/backup-cli.js backup  <dir>   write a backup of MONGODB_URI's database into <dir>
 *   node dist/database/backup-cli.js verify  <dir>   re-hash a backup against its manifest; reads no database
 *   node dist/database/backup-cli.js restore <dir>   restore into MONGODB_URI's database, which must be empty
 *
 * Exit codes: 0 done, 1 the backup is damaged or the restore was refused or
 * differs, 2 usage or connection error. Sessions are never backed up.
 * The restore drill is described in docs/operations/backup-and-restore.md.
 */
const USAGE = "usage: backup-cli backup|verify|restore <dir>";

async function main(): Promise<number> {
  const [command, dirArg, ...rest] = process.argv.slice(2);
  if (!command || !["backup", "verify", "restore"].includes(command) || !dirArg || rest.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const dir = resolve(dirArg);

  if (command === "verify") {
    const { manifest, problems } = await verifyBackup(dir);
    for (const problem of problems) console.error(`  problem: ${describeBackupProblem(problem)}`);
    const documents = manifest.collections.reduce((sum, c) => sum + c.count, 0);
    console.log(`backup from ${manifest.createdAt}: ${manifest.collections.length} collections, ${documents} documents`);
    return problems.length === 0 ? 0 : 1;
  }

  try {
    process.loadEnvFile(resolve(__dirname, "../../../../.env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("MONGODB_URI is not set");
    return 2;
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: "helpharbor-backup" });
  try {
    const db = client.db();
    const started = Date.now();
    if (command === "backup") {
      const manifest = await backupDatabase(db, dir);
      const documents = manifest.collections.reduce((sum, c) => sum + c.count, 0);
      console.log(`backed up ${documents} documents in ${manifest.collections.length} collections in ${Date.now() - started} ms`);
      return 0;
    }
    const summary = await restoreDatabase(db, dir);
    console.log(
      `restored ${summary.documents} documents in ${summary.collections} collections in ${Date.now() - started} ms; digests match`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    console.error(error.message);
    for (const problem of error.problems) console.error(`  problem: ${describeBackupProblem(problem)}`);
    return 1;
  } finally {
    await client.close();
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Driver errors can carry the connection string; print the message only.
    console.error(`backup script failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
