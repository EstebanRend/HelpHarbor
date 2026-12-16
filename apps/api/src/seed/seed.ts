import { resolve } from "node:path";
import { MongoClient } from "mongodb";
import { resetDemoDatabase, resetRefusal, runDemoSeed } from "./demo";

/*
 * Usage (reads MONGODB_URI and SEED_DEMO_PASSWORD from the root .env):
 *   pnpm seed                        create or update the demo data; a rerun changes nothing
 *   pnpm demo:reset                  drop the database and seed it again from nothing
 *   pnpm demo:reset --allow-remote   the same against a database that is not on this machine
 *
 * Exit codes: 0 done, 1 seed failed, 2 usage error or refused reset.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const reset = args.includes("--reset");
  const allowRemote = args.includes("--allow-remote");
  const unknown = args.filter((arg) => arg !== "--reset" && arg !== "--allow-remote");
  if (unknown.length > 0 || (allowRemote && !reset)) {
    console.error(`unknown or misplaced argument: ${[...unknown, ...(allowRemote && !reset ? ["--allow-remote"] : [])].join(" ")}\nusage: seed [--reset [--allow-remote]]`);
    return 2;
  }

  try {
    process.loadEnvFile(resolve(__dirname, "../../../../.env"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.error("seed failed: MONGODB_URI is not set");
    return 2;
  }
  if (reset) {
    const refusal = resetRefusal(uri, process.env, allowRemote);
    if (refusal) {
      console.error(`demo reset refused: ${refusal}`);
      return 2;
    }
  }

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, appName: "helpharbor-seed" });
  try {
    const db = client.db();
    const password = process.env.SEED_DEMO_PASSWORD ?? "";
    const log = (line: string) => console.log(line);
    if (reset) await resetDemoDatabase(db, password, log);
    else await runDemoSeed(db, password, log);
    return 0;
  } catch (error) {
    console.error(`seed failed: ${error instanceof Error ? error.message : String(error)}`);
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
    console.error(`seed failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  },
);
