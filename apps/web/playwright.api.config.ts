import { defineConfig, devices } from "@playwright/test";

const PORT = 3200;
const FAKE_API_PORT = 3201;

/**
 * Api-mode e2e (#20, PR 4a): the same app built with NEXT_PUBLIC_API_DOMAINS=auth,orders,pricing,account. Every /v1 call
 * is answered by the spec itself (page.route), so no API runs. The server-side catalog read (GH-164)
 * goes to e2e/fake-api.ts through API_ORIGIN. Own port and own build folder: it never touches the
 * default build. Run: pnpm test:e2e:api
 */
export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*-api.spec.ts",
  outputDir: "./test-results/artifacts-api",
  fullyParallel: true,
  retries: 0,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report-api" }]]
    : [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    // No test reaches Google (ESP-09): the GIS script is stubbed where it matters, and anywhere else
    // its host does not resolve, so a page never loads the real one.
    launchOptions: { args: ["--host-resolver-rules=MAP accounts.google.com ~NOTFOUND"] },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: "node e2e/fake-api.ts",
      url: `http://127.0.0.1:${FAKE_API_PORT}/v1/services`,
      env: { FAKE_API_PORT: String(FAKE_API_PORT) },
      reuseExistingServer: false,
    },
    {
      command: `pnpm exec next build && pnpm exec next start -p ${PORT}`,
      url: `http://localhost:${PORT}/fr/dev/ui`,
      env: {
        FG_DEV_UI: "1",
        NEXT_PUBLIC_FG_MOCK_DELAY_MS: "25",
        NEXT_PUBLIC_API_DOMAINS: "auth,orders,pricing,account",
        // A fake id: the Google button shows (ESP-09). Never a real one.
        NEXT_PUBLIC_GOOGLE_CLIENT_ID: "fake-client-id.apps.googleusercontent.com",
        NEXT_DIST_DIR: ".next-api",
        API_ORIGIN: `http://127.0.0.1:${FAKE_API_PORT}`,
      },
      reuseExistingServer: false,
      timeout: 300_000,
    },
  ],
});
