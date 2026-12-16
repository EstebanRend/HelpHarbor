import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REALTIME_CLIENT_EVENTS } from "@helpharbor/contracts";
import { AppModule } from "../app.module";
import { type RouteEntry, routeInventory } from "./route-inventory";

/**
 * Keeps `docs/security/endpoint-audit.md` equal to the routes the API really
 * serves and enforces the rules the audit settled on. A new route without an
 * access rule, or with one the table does not list, fails here.
 * `ROUTE_AUDIT_WRITE=1` rewrites the table after a reviewed change.
 */
const DOC = resolve(__dirname, "../../../../docs/security/endpoint-audit.md");
const START = "<!-- routes:start -->";
const END = "<!-- routes:end -->";

const PUBLIC_ROUTES = ["GET /api/v1/health", "POST /api/v1/auth/login", "POST /api/v1/inbound/email"];

function row(route: RouteEntry): string {
  const guards = route.guards.length > 0 ? route.guards.map((guard) => `\`${guard}\``).join(", ") : "-";
  const rateLimit = route.rateLimit === "-" ? "-" : `\`${route.rateLimit}\``;
  return `| ${route.method} | \`${route.path}\` | \`${route.access}\` | ${rateLimit} | ${guards} |`;
}

function table(routes: RouteEntry[]): string {
  return ["| Method | Path | Access | Rate limit | Route guards |", "|---|---|---|---|---|", ...routes.map(row)].join("\n");
}

function documented(): { doc: string; table: string } {
  const doc = readFileSync(DOC, "utf8");
  const start = doc.indexOf(START);
  const end = doc.indexOf(END);
  if (start < 0 || end < start) throw new Error(`${DOC} needs ${START} … ${END} markers`);
  return { doc, table: doc.slice(start + START.length, end).trim() };
}

describe("endpoint audit", () => {
  const routes = routeInventory(AppModule);
  const key = (route: RouteEntry) => `${route.method} ${route.path}`;

  it("finds the API's routes", () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(new Set(routes.map(key)).size).toBe(routes.length);
  });

  it("gives every route exactly one access rule", () => {
    expect(routes.filter((route) => route.conflicts.length > 0).map((route) => `${key(route)}: ${route.conflicts.join("; ")}`)).toEqual([]);
  });

  it("keeps public routes to the reviewed allowlist", () => {
    expect(routes.filter((route) => route.access === "public").map(key).sort()).toEqual([...PUBLIC_ROUTES].sort());
  });

  it("rate-limits every public write", () => {
    expect(routes.filter((route) => route.access === "public" && route.method !== "GET" && route.rateLimit === "-").map(key)).toEqual([]);
  });

  it("puts every model call behind the per-workspace AI limits", () => {
    const aiWrites = routes.filter((route) => route.path.includes("/ai/") && route.method === "POST" && !route.path.includes("/decision"));
    expect(aiWrites.length).toBeGreaterThan(0);
    expect(aiWrites.filter((route) => route.rateLimit !== "ai").map(key)).toEqual([]);
  });

  it("keeps tenant data behind a workspace: only auth routes skip it", () => {
    expect(routes.filter((route) => route.access === "session").every((route) => route.path.startsWith("/api/v1/auth/"))).toBe(true);
  });

  it("matches docs/security/endpoint-audit.md", () => {
    const expected = table(routes);
    const { doc, table: current } = documented();
    if (process.env.ROUTE_AUDIT_WRITE === "1" && current !== expected) {
      writeFileSync(DOC, `${doc.slice(0, doc.indexOf(START) + START.length)}\n${expected}\n${doc.slice(doc.indexOf(END))}`);
      return;
    }
    expect(current).toBe(expected);
  });

  it("lists every realtime client event in the doc", () => {
    const { doc } = documented();
    for (const event of Object.values(REALTIME_CLIENT_EVENTS)) expect(doc).toContain(`\`${event}\``);
  });
});
