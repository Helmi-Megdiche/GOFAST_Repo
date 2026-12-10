/**
 * Colors of the installable app (FE-13, GH-37): the web app manifest and the `theme-color` meta tag
 * need literal values, not CSS variables, and `packages/ui` is the only place allowed to hold hex.
 * `pwa-colors.test.ts` fails if they drift from the matching variables in `styles/tokens.css`.
 */

/** Browser bar and splash accent: `--fg-navy`, the color of the site header. */
export const PWA_THEME_COLOR = "#2a303c";

/** Splash screen background: `--fg-page`, the page background in light mode (dark mode is L2). */
export const PWA_BACKGROUND_COLOR = "#f4f5f7";
