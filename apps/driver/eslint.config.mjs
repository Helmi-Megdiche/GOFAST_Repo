import { reactConfig } from "@fastgo/config/eslint/react";

// Vite SPA: the shared base rules (logical CSS only, no hex) plus the React, hooks and a11y rules. No Next plugin.
export default [
  {
    ignores: [
      "dist/**",
      "dist-e2e/**",
      "dist-api/**",
      "dist-e2e-api/**",
      "dist-devapk/**",
      "android/**",
      "test-results/**",
      "playwright-report/**",
    ],
  },
  ...reactConfig(),
];
