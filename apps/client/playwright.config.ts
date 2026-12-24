import { defineConfig } from "@playwright/test";

// 3120 and 3121 in CI. A local run can use other ports: CLIENT_E2E_PORT=3130 pnpm test:e2e
const API_PORT = Number(process.env.CLIENT_E2E_PORT ?? 3120);
const MOCK_PORT = API_PORT + 1;

/**
 * The client app e2e (APP-01): two builds served side by side by `vite preview`, never into dist/ (the folder Capacitor ships).
 * "api" is the app on the real API (VITE_FG_DEV=1 for the browser token store), whose `/v1` the specs answer with page.route;
 * "mock" runs on the website's mock data. Phone only: 360 and 412 px wide.
 */
const phone = (width: number) => ({
  viewport: { width, height: 740 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
});

const server = (name: "api" | "mock", port: number, mock: "1" | "") => ({
  command: `pnpm exec vite build --outDir dist-e2e/${name} && pnpm exec vite preview --outDir dist-e2e/${name} --host 127.0.0.1 --strictPort --port ${port}`,
  url: `http://127.0.0.1:${port}/`,
  // Both set here, so an .env.local cannot change what is tested. No proxy: an unfaked /v1 call gets no API.
  env: { VITE_FG_DEV: "1", VITE_FG_MOCK: mock, FG_API_ORIGIN: "" },
  reuseExistingServer: false,
  timeout: 300_000,
});

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results/artifacts",
  fullyParallel: true,
  retries: 0,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : [["list"]],
  use: { baseURL: `http://127.0.0.1:${API_PORT}`, trace: "retain-on-failure" },
  metadata: { mockURL: `http://127.0.0.1:${MOCK_PORT}` },
  projects: [
    { name: "phone-360", use: { browserName: "chromium", ...phone(360) } },
    { name: "phone-412", use: { browserName: "chromium", ...phone(412) } },
  ],
  webServer: [server("api", API_PORT, ""), server("mock", MOCK_PORT, "1")],
});
