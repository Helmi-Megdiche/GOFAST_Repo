import { defineConfig, devices } from "@playwright/test";

/**
 * Full-stack smoke (GH-183): the real website against the real API through Caddy, nothing faked (no page.route, no
 * fake API). The stack is already up (infra/compose, see its README), so there is no webServer. One worker and no
 * retries: the tests share one stack and one database, and a retry would hide a rate limit or place a second order.
 * Run: pnpm --filter @fastgo/web test:e2e:smoke
 *
 * Order: the `setup` project (is the stack up and seeded?) runs first; then `smoke` runs smoke.spec.ts top to bottom.
 * Its tests that depend on each other (the order, 3 to 6) are one serial group, so a failure skips the rest of it.
 * The `apps` project (apps.spec.ts: the back office and the driver app, each on its own host) comes after `smoke`. It
 * depends on `setup` only, so a red smoke.spec.ts does not hide it; the single worker keeps the two apart.
 * The `day` project (day.spec.ts: one whole delivery day, website, back office and driver app together) comes next. It
 * depends on `setup` only and signs everyone in by itself.
 * The `money` project (money.spec.ts: merchants, returns, payouts, invoices and claims) is last, and signs everyone in
 * too. `day` and `money` alone run the worker, each from the end of its opening to its end.
 */
export default defineConfig({
  testDir: "./e2e-smoke",
  outputDir: "./test-results/artifacts-smoke",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  // Four sign-ins and a code read through docker take time; a click that waits for the real API gets 15 s.
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [["list"], ["html", { open: "never", outputFolder: "playwright-report-smoke" }]],
  use: {
    baseURL: process.env.SMOKE_BASE_URL ?? "https://localhost:18443",
    // Caddy's own certificate (`tls internal`).
    ignoreHTTPSErrors: true,
    locale: "fr-FR",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "setup", testMatch: /setup\.ts$/ },
    {
      name: "smoke",
      testMatch: /smoke\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
    {
      name: "apps",
      testMatch: /apps\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
    {
      name: "day",
      testMatch: /day\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
    {
      name: "money",
      testMatch: /money\.spec\.ts$/,
      use: { ...devices["Desktop Chrome"] },
      dependencies: ["setup"],
    },
  ],
});
