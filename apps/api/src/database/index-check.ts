import { isDeepStrictEqual } from "node:util";
import type { Db, Document, IndexDescription } from "mongodb";
import { COLLECTION_SPECS } from "./schema";

/** Options that change what an index enforces or which documents it covers. */
const COMPARED_OPTIONS = ["unique", "sparse", "expireAfterSeconds", "partialFilterExpression"] as const;

export type IndexProblem =
  | { kind: "missing_collection"; collection: string }
  | { kind: "missing_index"; collection: string; index: string }
  | { kind: "different_index"; collection: string; index: string; fields: string[] };

export interface IndexReport {
  collections: number;
  /** Declared indexes found with the declared key and options. */
  matching: number;
  /** Anything that makes the database differ from `COLLECTION_SPECS`; the check fails on these. */
  problems: IndexProblem[];
  /** Indexes in the database that the code does not declare (e.g. created by hand). Reported, not fatal. */
  extra: { collection: string; index: string }[];
}

/** Key order matters for compound indexes, so keys are compared as ordered pairs. */
function keyPairs(key: Document): [string, unknown][] {
  return Object.entries(key).map(([field, direction]) => [field, Number(direction)]);
}

/** The server reports `unique: false` and absent options inconsistently; treat both as unset. */
function option(index: Document, name: (typeof COMPARED_OPTIONS)[number]): unknown {
  const value = index[name];
  return value === false ? undefined : value;
}

/**
 * Compares the indexes declared for one collection with what `listIndexes`
 * returned. Pure, so it can be tested without a database.
 */
export function compareCollectionIndexes(
  collection: string,
  declared: readonly IndexDescription[],
  actual: readonly Document[],
): Pick<IndexReport, "matching" | "problems" | "extra"> {
  const byName = new Map(actual.map((index) => [String(index.name), index]));
  const problems: IndexProblem[] = [];
  let matching = 0;
  for (const want of declared) {
    const name = String(want.name);
    const have = byName.get(name);
    if (!have) {
      problems.push({ kind: "missing_index", collection, index: name });
      continue;
    }
    const fields: string[] = [];
    if (!isDeepStrictEqual(keyPairs(want.key as Document), keyPairs(have.key as Document))) fields.push("key");
    for (const opt of COMPARED_OPTIONS) {
      if (!isDeepStrictEqual(option(want as Document, opt), option(have, opt))) fields.push(opt);
    }
    if (fields.length > 0) problems.push({ kind: "different_index", collection, index: name, fields });
    else matching += 1;
  }
  const declaredNames = new Set(declared.map((index) => String(index.name)));
  const extra = actual
    .map((index) => String(index.name))
    .filter((name) => name !== "_id_" && !declaredNames.has(name))
    .map((index) => ({ collection, index }));
  return { matching, problems, extra };
}

/** Read-only: lists every declared collection's indexes and compares them. Creates nothing. */
export async function inspectIndexes(
  db: Db,
  specs: Readonly<Record<string, { indexes: IndexDescription[] }>> = COLLECTION_SPECS,
): Promise<IndexReport> {
  const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
  const report: IndexReport = { collections: 0, matching: 0, problems: [], extra: [] };
  for (const [name, spec] of Object.entries(specs)) {
    report.collections += 1;
    if (!existing.has(name)) {
      report.problems.push({ kind: "missing_collection", collection: name });
      continue;
    }
    const actual = await db.collection(name).listIndexes().toArray();
    const result = compareCollectionIndexes(name, spec.indexes, actual);
    report.matching += result.matching;
    report.problems.push(...result.problems);
    report.extra.push(...result.extra);
  }
  return report;
}

export function describeProblem(problem: IndexProblem): string {
  switch (problem.kind) {
    case "missing_collection":
      return `${problem.collection}: collection does not exist`;
    case "missing_index":
      return `${problem.collection}.${problem.index}: index missing`;
    case "different_index":
      return `${problem.collection}.${problem.index}: differs in ${problem.fields.join(", ")}`;
  }
}
