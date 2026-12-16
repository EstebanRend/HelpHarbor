import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REALTIME_CLIENT_EVENTS, REALTIME_SERVER_EVENTS } from "@helpharbor/contracts";
import { AppModule } from "../app.module";
import { routeInventory } from "../security/route-inventory";

/**
 * Keeps the frozen v1 surface in `docs/release/v1-scope.md` equal to what the
 * API serves, and the version the same everywhere it is written.
 * `RELEASE_SCOPE_WRITE=1` rewrites the tables after a reviewed change.
 */
const ROOT = resolve(__dirname, "../../../..");
const DOC = resolve(ROOT, "docs/release/v1-scope.md");
const PACKAGES = ["package.json", "apps/api/package.json", "apps/web/package.json", "apps/e2e/package.json", "packages/contracts/package.json", "packages/sla-engine/package.json"];

function between(doc: string, name: string): { start: number; end: number; body: string } {
  const open = `<!-- ${name}:start -->`;
  const close = `<!-- ${name}:end -->`;
  const start = doc.indexOf(open);
  const end = doc.indexOf(close);
  if (start < 0 || end < start) throw new Error(`${DOC} needs ${open} … ${close} markers`);
  return { start: start + open.length, end, body: doc.slice(start + open.length, end).trim() };
}

function apiTable(): string {
  const rows = routeInventory(AppModule).map((route) => `| ${route.method} | \`${route.path}\` |`);
  return ["| Method | Path |", "|---|---|", ...rows].join("\n");
}

function socketTable(): string {
  const rows = [
    ...Object.values(REALTIME_CLIENT_EVENTS).map((event) => `| client → server | \`${event}\` |`),
    ...Object.values(REALTIME_SERVER_EVENTS).map((event) => `| server → client | \`${event}\` |`),
  ];
  return ["| Direction | Event |", "|---|---|", ...rows].join("\n");
}

const version = readFileSync(resolve(ROOT, "VERSION"), "utf8").trim();

describe("v1 release scope", () => {
  const expected: Record<string, string> = { api: apiTable(), socket: socketTable() };

  if (process.env.RELEASE_SCOPE_WRITE === "1") {
    let doc = readFileSync(DOC, "utf8");
    for (const name of Object.keys(expected)) {
      const { start, end } = between(doc, name);
      doc = `${doc.slice(0, start)}\n${expected[name]}\n${doc.slice(end)}`;
    }
    writeFileSync(DOC, doc);
  }
  const doc = readFileSync(DOC, "utf8");

  it("lists exactly the routes the API serves", () => {
    expect(between(doc, "api").body).toBe(expected.api);
  });

  it("lists exactly the socket events of the realtime contract", () => {
    expect(between(doc, "socket").body).toBe(expected.socket);
  });

  it("is a semantic version written the same in VERSION, every package.json and the doc title", () => {
    expect(version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/);
    const versions = Object.fromEntries(PACKAGES.map((path) => [path, (JSON.parse(readFileSync(resolve(ROOT, path), "utf8")) as { version?: string }).version]));
    expect(versions).toEqual(Object.fromEntries(PACKAGES.map((path) => [path, version])));
    expect(doc.split("\n")[0]).toContain(version);
  });

  it("has a changelog section for the version", () => {
    const changelog = readFileSync(resolve(ROOT, "CHANGELOG.md"), "utf8");
    expect(changelog).toMatch(new RegExp(`^## ${version.replace(/\./g, "\\.")} — `, "m"));
  });
});
