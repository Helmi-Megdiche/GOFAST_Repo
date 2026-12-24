import { defineConfig, mergeConfig } from "vitest/config";
import viteConfig from "./vite.config.ts";

// Tests run as `vite` does (the aliases), on the API (`__FG_MOCK__` false) with the dev parts present.
export default defineConfig((env) =>
  mergeConfig(viteConfig({ ...env, command: "serve" }), {
    plugins: [],
    test: {
      environment: "happy-dom",
      // RV-08: `pnpm test:shifted` moves the system date 40 days ahead; the unit suite must stay green.
      setupFiles: ["src/test-setup.ts"],
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    },
  }),
);
