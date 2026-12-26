import regexp from "eslint-plugin-regexp";

/**
 * GH-682: no hand-written expression may take more than linear time on a text that does not match. `potential` also reports one whose
 * text is not known to fail after the match. An expression whose input is bounded keeps a disable comment that names the bound.
 */
export const regexpConfig = [
  {
    files: ["**/*.{ts,mts,js,mjs}"],
    ignores: ["**/*.test.ts", "**/int/**", "**/test/**"],
    plugins: { regexp },
    rules: {
      "regexp/no-super-linear-backtracking": ["error", { report: "potential" }],
      "regexp/no-super-linear-move": ["error", { report: "potential", ignorePartial: false }],
    },
  },
];
