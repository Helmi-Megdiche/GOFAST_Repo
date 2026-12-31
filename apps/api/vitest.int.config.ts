import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["src/test-global-setup.ts"],
    include: ["src/**/*.int.test.ts"],
    setupFiles: ["src/int/pg-guard.ts", "src/int/new-account-caps.ts"],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
});
