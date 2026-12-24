import { defineConfig } from "vitest/config";

/** PRO-08: a real WooCommerce shop against the real API. Its own command and CI job (`test:shop`): it pulls WordPress and WooCommerce. */
export default defineConfig({
  test: {
    globalSetup: ["src/test-global-setup.ts"],
    include: ["src/shop/**/*.shop.test.ts"],
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
