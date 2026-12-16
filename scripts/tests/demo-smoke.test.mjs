import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, test } from "node:test";
import { DEFAULT_EMAIL, formatReport, parseOptions, runSmoke, UsageError } from "../demo-smoke.mjs";

const PASSWORD = "demo-smoke-password-1";
const API_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
};

/** A stand-in for web + API behind one origin; `faults` switches individual answers off. */
function fakeDemo(faults) {
  const seen = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      const json = (status, value, headers = {}) => {
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/healthz") return json(200, { status: "ok", service: "helpharbor-web" });
      if (url.pathname === "/login") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end("<!doctype html><title>Sign in</title>");
      }
      if (url.pathname === "/api/v1/health") {
        if (faults.has("health")) return json(503, { error: { code: "unavailable" } }, API_HEADERS);
        const headers = faults.has("headers") ? { "x-powered-by": "Express" } : API_HEADERS;
        return json(200, { status: "ok", service: "helpharbor-api", version: "1.0.0-rc.1", environment: "production", uptimeSeconds: 42 }, headers);
      }
      if (url.pathname === "/api/v1/auth/login" && req.method === "POST") {
        const { email, password } = JSON.parse(body);
        if (password !== PASSWORD || faults.has("login")) return json(401, { error: { code: "invalid_credentials", message: `bad password ${password}` } }, API_HEADERS);
        return json(
          200,
          { user: { email }, activeTenant: { tenant: { slug: "acme-cloud" }, role: "agent" }, csrfToken: "c".repeat(43) },
          { ...API_HEADERS, "set-cookie": "hh_session=secret-session-token; Path=/; HttpOnly; SameSite=Lax" },
        );
      }
      const signedIn = req.headers.cookie === "hh_session=secret-session-token";
      if (url.pathname === "/api/v1/tickets") {
        if (!signedIn) return json(401, { error: { code: "unauthenticated" } });
        return json(200, { view: url.searchParams.get("view"), tickets: faults.has("empty") ? [] : [{ id: "t1" }, { id: "t2" }], nextCursor: null });
      }
      if (url.pathname === "/api/v1/realtime") {
        res.writeHead(200, { "content-type": "text/plain" });
        return res.end(faults.has("realtime") ? "not engine.io" : '0{"sid":"abc","upgrades":["websocket"]}');
      }
      if (url.pathname === "/api/v1/auth/logout" && req.method === "POST") {
        if (!signedIn || req.headers["x-csrf-token"] !== "c".repeat(43)) return json(403, { error: { code: "csrf_token_invalid" } });
        res.writeHead(204);
        return res.end();
      }
      json(404, { error: { code: "not_found" } });
    });
  });
  return { server, seen };
}

const servers = [];
async function start(faults = []) {
  const demo = fakeDemo(new Set(faults));
  await new Promise((resolve) => demo.server.listen(0, "127.0.0.1", resolve));
  servers.push(demo.server);
  const origin = `http://127.0.0.1:${demo.server.address().port}`;
  return { ...demo, options: parseOptions(["--web", origin, "--api", origin, "--allow-http", "--expect-version", "1.0.0-rc.1"], { DEMO_SMOKE_PASSWORD: PASSWORD }) };
}

after(() => {
  for (const server of servers) server.close();
});

test("parses the command line and refuses unusable settings", () => {
  const options = parseOptions(["--web", "https://demo.example/"], { DEMO_SMOKE_PASSWORD: "x" });
  assert.equal(options.web, "https://demo.example");
  assert.equal(options.api, null);
  assert.equal(options.email, DEFAULT_EMAIL);
  assert.equal(options.timeoutMs, 10_000);
  assert.equal(parseOptions(["--web", "https://d.example"], { DEMO_SMOKE_PASSWORD: "x", DEMO_SMOKE_EMAIL: "lena@t.example" }).email, "lena@t.example");

  const refusals = [
    [[], { DEMO_SMOKE_PASSWORD: "x" }, /--web is required/],
    [["--web", "https://d.example"], {}, /DEMO_SMOKE_PASSWORD/],
    [["--web", "http://d.example"], { DEMO_SMOKE_PASSWORD: "x" }, /must use https/],
    [["--web", "https://d.example/console"], { DEMO_SMOKE_PASSWORD: "x" }, /without a path/],
    [["--web", "https://user:pw@d.example"], { DEMO_SMOKE_PASSWORD: "x" }, /without a path/],
    [["--web", "not a url"], { DEMO_SMOKE_PASSWORD: "x" }, /not a URL/],
    [["--web", "https://d.example", "--timeout-ms", "0"], { DEMO_SMOKE_PASSWORD: "x" }, /positive whole number/],
    [["--web", "https://d.example", "--email"], { DEMO_SMOKE_PASSWORD: "x" }, /needs a value/],
    [["--web", "https://d.example", "--verbose"], { DEMO_SMOKE_PASSWORD: "x" }, /unknown argument/],
  ];
  for (const [argv, env, message] of refusals) assert.throws(() => parseOptions(argv, env), (error) => error instanceof UsageError && message.test(error.message));
});

test("passes against a healthy demo and leaves the session signed out", async () => {
  const { options, seen } = await start();
  const result = await runSmoke(options);
  assert.equal(result.ok, true, formatReport(result));
  assert.deepEqual(
    result.checks.map((c) => c.name),
    ["web liveness", "sign-in page", "API health (direct)", "API health (through the web origin)", "demo sign-in", "ticket queue", "realtime handshake", "sign-out"],
  );
  assert.match(result.checks.find((c) => c.name === "demo sign-in").detail, /workspace acme-cloud, role agent/);
  const login = seen.find((r) => r.path === "/api/v1/auth/login");
  assert.equal(login.headers.origin, options.web);
  assert.equal(seen.filter((r) => r.method !== "GET").length, 2, "only sign-in and sign-out write");
  assert.equal(seen.at(-1).path, "/api/v1/auth/logout");
});

test("never prints the password or the session cookie", async () => {
  const { options } = await start(["login"]);
  const text = JSON.stringify(await runSmoke(options)) + formatReport(await runSmoke(options));
  assert.ok(!text.includes(PASSWORD));
  const healthy = await start();
  const report = JSON.stringify(await runSmoke(healthy.options));
  assert.ok(!report.includes("secret-session-token"));
});

test("reports each kind of fault and skips session checks after a failed sign-in", async () => {
  const cases = [
    [["health"], "API health (through the web origin)", /HTTP 503 unavailable/],
    [["headers"], "API health (direct)", /header x-content-type-options/],
    [["empty"], "ticket queue", /queue is empty/],
    [["realtime"], "realtime handshake", /not an Engine.IO open packet/],
  ];
  for (const [faults, name, detail] of cases) {
    const { options } = await start(faults);
    const result = await runSmoke(options);
    assert.equal(result.ok, false);
    const check = result.checks.find((c) => c.name === name);
    assert.equal(check.status, "fail", name);
    assert.match(check.detail, detail);
  }

  const { options } = await start(["login"]);
  const result = await runSmoke(options);
  assert.match(result.checks.find((c) => c.name === "demo sign-in").detail, /HTTP 401 invalid_credentials/);
  for (const name of ["ticket queue", "realtime handshake", "sign-out"]) assert.equal(result.checks.find((c) => c.name === name).status, "skipped");
  assert.match(formatReport(result), /4 of 8 checks failed or were skipped/);
});

test("fails on a version mismatch, slow answers and unreachable hosts", async () => {
  const { options } = await start();
  const wrongVersion = await runSmoke({ ...options, expectVersion: "1.0.0" });
  assert.match(wrongVersion.checks.find((c) => c.name === "API health (direct)").detail, /expected 1.0.0/);

  let clock = 0;
  const slow = await runSmoke({ ...options, slowMs: 50 }, { now: () => (clock += 100) });
  assert.ok(slow.checks.every((c) => c.status === "fail" && /slower than 50 ms/.test(c.detail)));

  const spare = createServer();
  await new Promise((resolve) => spare.listen(0, "127.0.0.1", resolve));
  const { port } = spare.address();
  await new Promise((resolve) => spare.close(resolve));
  const closed = await runSmoke({ ...options, web: `http://127.0.0.1:${port}`, api: null, timeoutMs: 2000 });
  assert.equal(closed.checks[0].status, "fail");
  assert.match(closed.checks[0].detail, /request failed \(ECONNREFUSED\)/);
});
