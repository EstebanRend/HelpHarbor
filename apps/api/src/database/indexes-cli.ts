import { resolve } from "node:path";
import { MongoClient } from "mongodb";
import { describeProblem, inspectIndexes } from "./index-check";
import { ensureKbSearchIndexes } from "../kb/kb-retriever";
import { ensureCollections } from "./schema";

/*
 * Usage (after `pnpm build`, or inside the API container):
 *   node dist/database/indexes-cli.js          create collections, validators and indexes, then verify them
 *   node dist/database/indexes-cli.js --check  only verify; changes nothing
 *
 * Exit codes: 0 every declared index exists with its declared key and options,
 * 1 something is missing or different, 2 usage or connection error.
 * With KB_RETRIEVAL=atlas the Atlas Search indexes of kb_chunks are created
 * (or, with --check, required) too; KB_VECTOR_DIMENSIONS gives the embedding
 * size (default 256, the mock embedder's).
 * Staging runs the first form as the pre-deploy command, so a release whose
 * indexes cannot be built never starts serving traffic.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const unknown = args.filter((arg) => arg !== "--check");
  if (unknown.length > 0) {
    console.error(`unknown argument: ${unknown.join(" ")}\nusage: indexes-cli [--check]`);
    return 2;
  }
  const checkOnly = args.includes("--check");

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

  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, appName: "helpharbor-indexes" });
  try {
    const db = client.db();
    if (!checkOnly) {
      const started = Date.now();
      await ensureCollections(db);
      console.log(`applied collections, validators and indexes in ${Date.now() - started} ms`);
    }
    const report = await inspectIndexes(db);
    console.log(`checked ${report.collections} collections: ${report.matching} indexes match`);
    for (const extra of report.extra) console.log(`  note: ${extra.collection}.${extra.index} is not declared in code`);
    for (const problem of report.problems) console.error(`  problem: ${describeProblem(problem)}`);
    let searchProblems = 0;
    if (process.env.KB_RETRIEVAL === "atlas") {
      const dimensions = Number(process.env.KB_VECTOR_DIMENSIONS ?? 256);
      if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 8192) {
        console.error("KB_VECTOR_DIMENSIONS must be an integer from 1 to 8192");
        return 2;
      }
      const missing = await ensureKbSearchIndexes(db, dimensions, !checkOnly);
      for (const name of missing) console.error(`  problem: search index kb_chunks.${name} is missing`);
      searchProblems = missing.length;
      if (!checkOnly) console.log("requested Atlas Search indexes for kb_chunks (they build in the background)");
    }
    return report.problems.length === 0 && searchProblems === 0 ? 0 : 1;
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
    console.error(`index script failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  },
);
