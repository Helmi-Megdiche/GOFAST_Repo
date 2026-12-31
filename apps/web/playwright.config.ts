import { defineConfig, devices } from "@playwright/test";

// 3100 by default; .claude/skills/fastgo-e2e-fast/run.sh sets E2E_PORT for its own server.
const PORT = Number(process.env.E2E_PORT ?? 3100);

export default defineConfig({
  testDir: "./e2e",
  // The api-mode spec has its own config and build (playwright.api.config.ts): the shards stay as they are.
  testIgnore: "**/*-api.spec.ts",
  // Playwright empties outputDir before each run. Screenshots go to test-results/shots,
  // a sibling folder, so they survive.
  outputDir: "./test-results/artifacts",
  fullyParallel: true,
  retries: 0,
  // In CI each shard writes a blob; the e2e-report job merges the three into one HTML report.
  reporter: process.env.CI
    ? [["list"], ["blob"]]
    : [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    // FE-09: this build has the audience banner on, so every spec starts with the cookie choice
    // already made (refused, dated when the run starts: a spec clock set earlier still reads it as
    // valid, and the date never ages out of CONSENT_VALIDITY_MS). No banner, no tracking: other specs
    // are unaffected. analytics.spec.ts
    // starts from an empty storage instead.
    storageState: {
      cookies: [],
      origins: [
        {
          origin: `http://localhost:${PORT}`,
          localStorage: [
            {
              name: "fg.consent.v1",
              value: JSON.stringify({ analytics: false, at: new Date().toISOString() }),
            },
          ],
        },
      ],
    },
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Production build: deterministic fonts and no dev overlay. /dev/ui is 404 in production
    // unless FG_DEV_UI=1, which is set here for the test build only.
    command: `pnpm exec next build && pnpm exec next start -p ${PORT}`,
    url: `http://localhost:${PORT}/fr/dev/ui`,
    // NEXT_PUBLIC_FG_MOCK_DELAY_MS is inlined at build time: 25 ms instead of 350 ms of fake
    // network time, so the suite does not spend minutes asleep (#76).
    env: {
      FG_DEV_UI: "1",
      NEXT_PUBLIC_FG_MOCK_DELAY_MS: "25",
      // FE-09: the banner and the loader are built in; they stay inert until a test accepts.
      NEXT_PUBLIC_ANALYTICS: "matomo",
      // PRO-08: the Shopify page exists and /pro/api shows its card. Fake values; App Bridge is stubbed.
      SHOPIFY_CLIENT_ID: "fake-shopify-client-id",
      NEXT_PUBLIC_SHOPIFY_APP_URL: "https://apps.shopify.com/fake-app",
    },
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
