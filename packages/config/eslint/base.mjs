import { readFileSync } from "node:fs";
import js from "@eslint/js";
import tseslint from "typescript-eslint";
import globals from "globals";

/**
 * CLAUDE.md rules enforced by lint:
 *  - RTL: logical CSS only (no ml-*, mr-*, pl-*, pr-*, left-*, right-*, text-left, text-right ...)
 *  - Design tokens: no hex colors in app code (packages/ui is the only place allowed to hold them)
 *  - Design tokens: no class from a Tailwind default scale that our theme cleared (it makes no CSS)
 */
const PHYSICAL_CLASS =
  "(^|\\s)(-?)(ml|mr|pl|pr|left|right|rounded-l|rounded-r|border-l|border-r|scroll-ml|scroll-mr|scroll-pl|scroll-pr)-\\S|(^|\\s)(text-left|text-right|float-left|float-right|clear-left|clear-right)(\\s|$)";
const HEX_COLOR = "^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$|#[0-9a-fA-F]{6}\\b";

/**
 * The default theme keys of Tailwind 4.3.4 (tailwindcss/theme.css), written out because this package cannot import tailwind.
 * packages/ui/src/styles/theme.css clears these scales, so a key it does not set again makes no CSS (`text-4xl` showed at 15 px).
 */
const TAILWIND_DEFAULTS = {
  text: ["xs", "sm", "base", "lg", "xl", ..."23456789".split("").map((n) => `${n}xl`)],
  radius: ["xs", "sm", "md", "lg", "xl", "2xl", "3xl", "4xl"],
  shadow: ["2xs", "xs", "sm", "md", "lg", "xl", "2xl", "inner"],
  font: ["sans", "serif", "mono"],
  breakpoint: ["sm", "md", "lg", "xl", "2xl"],
  color: [
    "black",
    "white",
    ...(
      "amber blue cyan emerald fuchsia gray green indigo lime mauve mist neutral olive orange pink purple red rose sky slate stone " +
      "taupe teal violet yellow zinc"
    )
      .split(" ")
      .map((name) => `${name}-(?:50|[1-9]00|950)`),
  ],
};

const THEME_FILE = "packages/ui/src/styles/theme.css";
const theme = readFileSync(new URL("../../ui/src/styles/theme.css", import.meta.url), "utf8");

/** The default keys of a scale that our theme does not set, so a token added there is allowed by itself. */
const missing = (scale) =>
  TAILWIND_DEFAULTS[scale]
    .filter(
      (key) =>
        // A palette entry is a pattern: any shade set in the theme would need its own list here.
        !new RegExp(`--${scale}-${key}\\s*:`).test(theme),
    )
    .join("|") || "(?!)";

// A class starts a string or follows a space, after any variants (`dark:`, `[&>p]:`). No "\u002F" may be typed as a slash: the
// selector's regex ends at the first one.
const CLASS_START = "(?<!\\S)(?:(?:\\[[^\\s\\]]*\\]|[^\\s:\\[\\]])+:)*!?";
const CLASS_END = "(?=!?(?:\\u002F\\S+)?(?!\\S))";
const COLOR_UTILITY =
  "(?:bg|text|border(?:-[trblxyse]|-bs|-be)?|ring|ring-offset|inset-ring|outline|fill|stroke|from|via|to|divide|accent|caret|decoration|placeholder|shadow|inset-shadow|drop-shadow|text-shadow)";
const NO_CSS_CLASS = `${CLASS_START}(?:${[
  `(?:text-(?:${missing("text")})`,
  `rounded(?:-(?:s|e|t|r|b|l|ss|se|ee|es|tl|tr|br|bl))?-(?:${missing("radius")})`,
  `shadow-(?:${missing("shadow")})`,
  `font-(?:${missing("font")})`,
  `${COLOR_UTILITY}-(?:${missing("color")}))${CLASS_END}`,
  `(?:max-|min-)?(?:${missing("breakpoint")}):(?=\\S)`,
].join("|")})`;

const message = (what) => ({
  physical: `Physical direction class (${what}). Use logical classes: ms-*, me-*, ps-*, pe-*, start-*, end-*, text-start, text-end, rounded-s-*, rounded-e-*, border-s-*, border-e-*.`,
  hex: `Hex color "${what}". Use a design token from @fastgo/ui (no hex values in app code).`,
  noCss: `This class makes no CSS: ${THEME_FILE} clears Tailwind's default scale and does not set this key. Use a token of that file, or add one there.`,
});

const restrictedSyntax = (allowHex) => [
  ...[
    ["Literal", "value"],
    ["TemplateElement", "value.raw"],
  ].map(([type, prop]) => ({
    selector: `${type}[${prop}=/${PHYSICAL_CLASS}/]`,
    message: message("ml-*, mr-*, left-*, right-*, text-left ...").physical,
  })),
  ...[
    ["Literal", "value"],
    ["TemplateElement", "value.raw"],
  ].map(([type, prop]) => ({
    selector: `${type}[${prop}=/${NO_CSS_CLASS}/]`,
    message: message("").noCss,
  })),
  ...(allowHex
    ? []
    : [
        {
          selector: `Literal[value=/${HEX_COLOR}/]`,
          message: message("#rrggbb").hex,
        },
        {
          selector: `TemplateElement[value.raw=/${HEX_COLOR}/]`,
          message: message("#rrggbb").hex,
        },
      ]),
];

/** @param {{ allowHex?: boolean }} [options] */
export function baseConfig(options = {}) {
  return tseslint.config(
    {
      ignores: [
        "**/node_modules/**",
        "**/.next/**",
        "**/.turbo/**",
        "**/dist/**",
        "**/coverage/**",
        "**/test-results/**",
        "**/playwright-report/**",
        "**/next-env.d.ts",
      ],
    },
    js.configs.recommended,
    ...tseslint.configs.recommended,
    {
      languageOptions: {
        globals: { ...globals.browser, ...globals.node },
      },
      rules: {
        "@typescript-eslint/consistent-type-imports": [
          "error",
          { fixStyle: "inline-type-imports" },
        ],
        "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
        "no-restricted-syntax": ["error", ...restrictedSyntax(Boolean(options.allowHex))],
      },
    },
    {
      // Config files and scripts may use any syntax
      files: ["**/*.config.{js,mjs,ts}", "**/scripts/**"],
      rules: { "no-restricted-syntax": "off" },
    },
  );
}

export default baseConfig();
