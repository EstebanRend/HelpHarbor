#!/usr/bin/env node
/*
 * Smoke test and monitor for a deployed HelpHarbor demo (staging or the
 * public demo). Read-only: it signs in as one demo account, reads the queue
 * and signs out again, so it can run every few minutes without changing data.
 *
 *   DEMO_SMOKE_PASSWORD=… node scripts/demo-smoke.mjs --web https://demo.example
 *     [--api https://api.demo.example] [--expect-version 1.0.0-rc.1]
 *     [--email ana.agent@acme-cloud.example] [--timeout-ms 10000]
 *     [--slow-ms 2000] [--allow-http] [--json]
 *
 * Exit codes: 0 every check passed, 1 a check failed, 2 usage error.
 * The password and session cookie are never printed.
 */
import { pathToFileURL } from "node:url";

export const DEFAULT_EMAIL = "ana.agent@acme-cloud.example";

const USAGE =
  "usage: demo-smoke --web <url> [--api <url>] [--expect-version <v>] [--email <address>] [--timeout-ms <n>] [--slow-ms <n>] [--allow-http] [--json]\n" +
  "       the password comes from DEMO_SMOKE_PASSWORD";

export class UsageError extends Error {}

function parseOrigin(value, name, allowHttp) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new UsageError(`${name} is not a URL`);
  }
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new UsageError(`${name} must use https (pass --allow-http for a local run)`);
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) {
    throw new UsageError(`${name} must be an origin like https://demo.example, without a path`);
  }
  return url.origin;
}

function parsePositive(value, name) {
  if (!/^\d+$/.test(value ?? "") || Number(value) < 1) throw new UsageError(`${name} must be a positive whole number`);
  return Number(value);
}

/** Reads the command line and environment; throws UsageError for anything it can't use. */
export function parseOptions(argv, env) {
  const flags = new Set(["--allow-http", "--json"]);
  const valued = new Set(["--web", "--api", "--expect-version", "--email", "--timeout-ms", "--slow-ms"]);
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (flags.has(arg)) raw[arg] = true;
    else if (valued.has(arg)) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`${arg} needs a value`);
      raw[arg] = argv[(i += 1)];
    } else throw new UsageError(`unknown argument: ${arg}`);
  }
  if (!raw["--web"]) throw new UsageError("--web is required");
  const allowHttp = raw["--allow-http"] === true;
  const password = env.DEMO_SMOKE_PASSWORD ?? "";
  if (password.length === 0) throw new UsageError("DEMO_SMOKE_PASSWORD is not set");
  const email = raw["--email"] ?? env.DEMO_SMOKE_EMAIL ?? DEFAULT_EMAIL;
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new UsageError("--email is not an email address");
  return {
    web: parseOrigin(raw["--web"], "--web", allowHttp),
    api: raw["--api"] ? parseOrigin(raw["--api"], "--api", allowHttp) : null,
    expectVersion: raw["--expect-version"] ?? null,
    email,
    password,
    timeoutMs: raw["--timeout-ms"] ? parsePositive(raw["--timeout-ms"], "--timeout-ms") : 10_000,
    slowMs: raw["--slow-ms"] ? parsePositive(raw["--slow-ms"], "--slow-ms") : 2_000,
    json: raw["--json"] === true,
  };
}

class CheckFailure extends Error {}

function fail(message) {
  throw new CheckFailure(message);
}

async function readJson(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return fail(`HTTP ${response.status}, body is not JSON`);
  }
}

/** The API answers every error as `{ error: { code } }`; only the code is shown. */
function describeError(response, body) {
  const code = body && typeof body === "object" && body.error && typeof body.error.code === "string" ? body.error.code : null;
  return `HTTP ${response.status}${code ? ` ${code}` : ""}`;
}

const API_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function checkApiHeaders(response) {
  for (const [name, expected] of Object.entries(API_HEADERS)) {
    if (response.headers.get(name) !== expected) fail(`header ${name} is ${JSON.stringify(response.headers.get(name))}, expected ${expected}`);
  }
  if (!(response.headers.get("content-security-policy") ?? "").includes("default-src 'none'")) fail("API responses lack the default-src 'none' CSP");
  if (response.headers.get("x-powered-by") !== null) fail("x-powered-by is set");
}

function checkHealth(body, options) {
  if (body.status !== "ok" || body.service !== "helpharbor-api") fail(`unexpected health body (status ${JSON.stringify(body.status)})`);
  if (options.expectVersion && body.version !== options.expectVersion) fail(`API version ${JSON.stringify(body.version)}, expected ${options.expectVersion}`);
  return `version ${body.version}, ${body.environment}, up ${body.uptimeSeconds}s`;
}

function sessionCookie(response) {
  const lines = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = line.split(";", 1)[0];
    if (pair.includes("=") && /;\s*httponly/i.test(line)) return pair;
  }
  return null;
}

/**
 * Runs every check in order and returns `{ ok, checks }`. Later checks that
 * need a session are skipped (not failed again) when sign-in failed.
 */
export async function runSmoke(options, { fetchImpl = fetch, now = () => performance.now() } = {}) {
  const checks = [];
  const state = { cookie: null, csrf: null };

  async function request(url, init = {}) {
    return fetchImpl(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(options.timeoutMs) });
  }

  async function check(name, run, { needsSession = false } = {}) {
    if (needsSession && !state.cookie) {
      checks.push({ name, status: "skipped", ms: 0, detail: "no session" });
      return;
    }
    const started = now();
    try {
      const detail = (await run()) ?? "";
      const ms = Math.round(now() - started);
      const slow = ms > options.slowMs;
      checks.push({ name, status: slow ? "fail" : "ok", ms, detail: slow ? `slower than ${options.slowMs} ms${detail ? `; ${detail}` : ""}` : detail });
    } catch (error) {
      const detail = error instanceof CheckFailure ? error.message : error?.name === "TimeoutError" ? `no answer within ${options.timeoutMs} ms` : `request failed (${error?.cause?.code ?? error?.name ?? "error"})`;
      checks.push({ name, status: "fail", ms: Math.round(now() - started), detail });
    }
  }

  await check("web liveness", async () => {
    const response = await request(`${options.web}/healthz`);
    const body = await readJson(response);
    if (response.status !== 200 || body.status !== "ok" || body.service !== "helpharbor-web") fail(`HTTP ${response.status}, status ${JSON.stringify(body.status)}`);
  });

  await check("sign-in page", async () => {
    const response = await request(`${options.web}/login`);
    const type = response.headers.get("content-type") ?? "";
    await response.arrayBuffer();
    if (response.status !== 200 || !type.startsWith("text/html")) fail(`HTTP ${response.status} ${type}`);
  });

  if (options.api) {
    await check("API health (direct)", async () => {
      const response = await request(`${options.api}/api/v1/health`);
      const body = await readJson(response);
      if (response.status !== 200) fail(describeError(response, body));
      checkApiHeaders(response);
      return checkHealth(body, options);
    });
  }

  await check("API health (through the web origin)", async () => {
    const response = await request(`${options.web}/api/v1/health`);
    const body = await readJson(response);
    if (response.status !== 200) fail(describeError(response, body));
    checkApiHeaders(response);
    return checkHealth(body, options);
  });

  await check("demo sign-in", async () => {
    const response = await request(`${options.web}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: options.web },
      body: JSON.stringify({ email: options.email, password: options.password }),
    });
    const body = await readJson(response);
    if (response.status !== 200) fail(describeError(response, body));
    const cookie = sessionCookie(response);
    if (!cookie) fail("no HttpOnly session cookie in the answer");
    if (options.web.startsWith("https:") && !(response.headers.getSetCookie?.() ?? []).some((line) => /;\s*secure/i.test(line))) fail("session cookie is not Secure");
    if (typeof body.csrfToken !== "string" || !body.activeTenant?.tenant?.slug) fail("answer lacks the CSRF token or an active workspace");
    state.cookie = cookie;
    state.csrf = body.csrfToken;
    return `workspace ${body.activeTenant.tenant.slug}, role ${body.activeTenant.role}`;
  });

  await check(
    "ticket queue",
    async () => {
      const response = await request(`${options.web}/api/v1/tickets?view=all&limit=5`, { headers: { cookie: state.cookie } });
      const body = await readJson(response);
      if (response.status !== 200) fail(describeError(response, body));
      if (!Array.isArray(body.tickets) || body.tickets.length === 0) fail("the queue is empty — was the demo seeded?");
      return `${body.tickets.length} tickets on the first page`;
    },
    { needsSession: true },
  );

  await check(
    "realtime handshake",
    async () => {
      const response = await request(`${options.web}/api/v1/realtime?EIO=4&transport=polling`, { headers: { cookie: state.cookie, origin: options.web } });
      const text = await response.text();
      if (response.status !== 200 || !text.startsWith("0{")) fail(`HTTP ${response.status}, not an Engine.IO open packet`);
    },
    { needsSession: true },
  );

  await check(
    "sign-out",
    async () => {
      const response = await request(`${options.web}/api/v1/auth/logout`, {
        method: "POST",
        headers: { cookie: state.cookie, origin: options.web, "x-csrf-token": state.csrf },
      });
      if (response.status !== 204) fail(describeError(response, await readJson(response)));
      await response.arrayBuffer();
    },
    { needsSession: true },
  );

  return { ok: checks.every((c) => c.status === "ok"), checks };
}

export function formatReport(result) {
  const lines = result.checks.map((c) => `${c.status === "ok" ? "ok  " : c.status === "skipped" ? "skip" : "FAIL"} ${c.name} (${c.ms} ms)${c.detail ? ` — ${c.detail}` : ""}`);
  const failed = result.checks.filter((c) => c.status !== "ok").length;
  lines.push(result.ok ? `all ${result.checks.length} checks passed` : `${failed} of ${result.checks.length} checks failed or were skipped`);
  return lines.join("\n");
}

async function main() {
  let options;
  try {
    options = parseOptions(process.argv.slice(2), process.env);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    console.error(`${error.message}\n${USAGE}`);
    return 2;
  }
  const result = await runSmoke(options);
  console.log(options.json ? JSON.stringify({ web: options.web, api: options.api, at: new Date().toISOString(), ...result }) : formatReport(result));
  return result.ok ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`demo-smoke crashed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    },
  );
}
