import { defineConfig, devices } from "@playwright/test";

/**
 * Runs against the production builds (`pnpm build`) of the API and web app,
 * on a MongoDB that `pnpm seed` has filled (demo accounts and synthetic tickets). Both servers are started here;
 * locally, already-running ones on the same ports are reused.
 *
 * The web build bakes in `API_BASE_URL`, so when changing E2E_API_PORT,
 * build the web app with the matching `API_BASE_URL`.
 *
 * Deployed environments (staging): set E2E_BASE_URL to the web origin and no
 * servers are started. Inbound webhook calls then go through the web origin's
 * `/api/*` proxy unless E2E_API_URL is set, and INBOUND_WEBHOOK_SECRET and
 * SEED_DEMO_PASSWORD must be that environment's values.
 */
const CI = Boolean(process.env.CI);
const WEB_PORT = Number(process.env.E2E_WEB_PORT ?? 3000);
const API_PORT = Number(process.env.E2E_API_PORT ?? 4000);
const DEPLOYED_URL = process.env.E2E_BASE_URL?.replace(/\/+$/, "");
const WEB_URL = DEPLOYED_URL ?? `http://localhost:${WEB_PORT}`;
if (DEPLOYED_URL) {
  if (!process.env.INBOUND_WEBHOOK_SECRET) throw new Error("Set INBOUND_WEBHOOK_SECRET to the deployed environment's secret");
  process.env.E2E_API_URL ||= DEPLOYED_URL;
} else {
  // The inbound tests sign webhook calls with this secret; the API below is started with it.
  // A reused local API must have been started with the same INBOUND_WEBHOOK_SECRET.
  process.env.INBOUND_WEBHOOK_SECRET ||= "e2e-only-inbound-secret-not-for-real-use";
  process.env.E2E_API_URL = `http://localhost:${API_PORT}`;
}

export default defineConfig({
  testDir: "./tests",
  fullyParallel: true,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  reporter: CI ? [["github"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: WEB_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: DEPLOYED_URL ? undefined : [
    {
      command: "node dist/main.js",
      cwd: "../api",
      url: `http://localhost:${API_PORT}/api/v1/health`,
      // Every test signs in through the same web server address, so the per-address sign-in limit is off here.
      env: { API_PORT: String(API_PORT), WEB_ORIGIN: WEB_URL, INBOUND_WEBHOOK_SECRET: process.env.INBOUND_WEBHOOK_SECRET, RATE_LIMIT_LOGIN_PER_MINUTE: "0" },
      reuseExistingServer: !CI,
      timeout: 60_000,
    },
    {
      command: `pnpm exec next start --port ${WEB_PORT}`,
      cwd: "../web",
      url: `${WEB_URL}/login`,
      // Server Components call the API directly; `/api/*` rewrites were fixed at build time.
      env: { API_BASE_URL: `http://localhost:${API_PORT}` },
      reuseExistingServer: !CI,
      timeout: 60_000,
    },
  ],
});
