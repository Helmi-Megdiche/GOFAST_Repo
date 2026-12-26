import { defineConfig } from "@playwright/test";

// 3110 in CI. A local run can use another port: DRIVER_E2E_PORT=3112 pnpm test:e2e
const PORT = Number(process.env.DRIVER_E2E_PORT ?? 3110);

/**
 * The driver app e2e (GH-49 D0): a production build with VITE_FG_DEV=1 (it has the dev enrolment screen) served by `vite preview` on its
 * own port. It goes to dist-e2e, never to dist/, which is the folder Capacitor ships (webDir).
 * Phone only: 360 and 412 px wide. No API: the app is mock-first (offline-start.spec.ts brings its own fake server).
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
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    // A driver phone that already allowed the location (LIV-02): without it every on-duty screen would show the refused-permission alert.
    // The positions spec clears this to test a refusal.
    permissions: ["geolocation"],
    geolocation: { latitude: 36.8065, longitude: 10.1815, accuracy: 15 },
  },
  projects: [
    { name: "phone-360", use: { browserName: "chromium", ...phone(360) } },
    // English runs at 360 px only: the narrow width is where a text is cut first (T32, QB3).
    {
      name: "phone-412",
      grepInvert: /\(en\)| in en\b/,
      use: { browserName: "chromium", ...phone(412) },
    },
  ],
  webServer: {
    // The second build is the API one, without the dev tools, for the specs that run it on `e2e/fake-stack.ts` (ZC2).
    command: `pnpm exec vite build --outDir dist-e2e && pnpm --filter @fastgo/contract bundle && VITE_FG_DEV= VITE_FG_API_DOMAINS=auth,missions,cash pnpm exec vite build --outDir dist-e2e-api && pnpm exec vite preview --outDir dist-e2e --host 127.0.0.1 --strictPort --port ${PORT}`,
    url: `http://127.0.0.1:${PORT}/`,
    env: { VITE_FG_DEV: "1" },
    reuseExistingServer: false,
    timeout: 300_000,
  },
});
