import { defineConfig } from "@playwright/test";

const PORT = 3110;

/**
 * The driver app e2e (GH-49 D0): a production build with VITE_FG_DEV=1 served by `vite preview` on its own port.
 * Phone only: 360 and 412 px wide. No API: the app is mock-first.
 */
const phone = (width: number) => ({
  viewport: { width, height: 740 },
  isMobile: true,
  hasTouch: true,
  deviceScaleFactor: 2,
});

export default defineConfig({
  testDir: "./e2e",
  outputDir: "./test-results/artifacts",
  fullyParallel: true,
  retries: 0,
  reporter: process.env.CI
    ? [["list"], ["html", { open: "never", outputFolder: "playwright-report" }]]
    : [["list"]],
  use: { baseURL: `http://127.0.0.1:${PORT}`, trace: "retain-on-failure" },
  projects: [
    { name: "phone-360", use: { browserName: "chromium", ...phone(360) } },
    { name: "phone-412", use: { browserName: "chromium", ...phone(412) } },
  ],
  webServer: {
    command: `pnpm exec vite build && pnpm exec vite preview --host 127.0.0.1 --strictPort --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    env: { VITE_FG_DEV: "1" },
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
