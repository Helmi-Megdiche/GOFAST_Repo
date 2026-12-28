import { nextConfig } from "@fastgo/config/eslint/next";

// `.next-api` is the build folder of the api-mode e2e (NEXT_DIST_DIR), not source.
const config = [
  { ignores: [".next-api/**"] },
  ...nextConfig(),
  {
    // GH-162: zod's JIT probe (`new Function`) is reported by the CSP as 'unsafe-eval'. src/lib/zod.ts turns
    // the JIT off and re-exports `z`: it is the only file allowed to import "zod". The exact module names are
    // listed, so "@hookform/resolvers/zod" is not matched.
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/lib/zod.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: ["zod", "zod/v4", "zod/v4/core", "zod/mini", "zod/v3"].map((name) => ({
            name,
            message:
              'Import { z } from "@/lib/zod", not from "zod": it turns zod\'s JIT off so the CSP sees no unsafe-eval (GH-162).',
          })),
        },
      ],
    },
  },
  {
    // A missing text only logs to the console: ./e2e/texts.ts turns it into a failure of every test.
    files: ["e2e/**/*.ts"],
    ignores: ["e2e/texts.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@playwright/test",
              importNames: ["test"],
              message: 'Import { test } from "./texts" (or "./contract" in api mode).',
            },
          ],
        },
      ],
    },
  },
];

export default config;
