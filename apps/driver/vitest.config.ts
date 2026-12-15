import path from "node:path";
import { defineConfig } from "vitest/config";

// Tests always run with the mock auth in the bundle (the API adapters are built by hand in their own tests).
export default defineConfig({
  define: { __FG_MOCK_AUTH__: "true" },
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  test: {
    environment: "happy-dom",
    // RV-08: `pnpm test:shifted` moves the system date 40 days ahead; the unit suite must stay green.
    setupFiles: ["src/test-setup.ts"],
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
  },
});
