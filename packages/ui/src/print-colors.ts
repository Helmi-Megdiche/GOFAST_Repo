/**
 * Colors of printed documents (INV7, ESP-05: the invoice, receipt and credit-note PDFs of apps/api). A PDF reads no CSS variable, so it needs
 * literal values, and `packages/ui` is the only place allowed to hold hex. `print-colors.test.ts` fails if they drift from `styles/tokens.css`.
 * No React here: the API imports this file alone (`@fastgo/ui/print-colors`).
 */
export const PRINT_COLORS = {
  /** `--fg-ink`, main text. */
  ink: "#2a303c",
  /** `--fg-muted`, secondary text. */
  muted: "#5a6372",
  /** `--fg-line`, rules. */
  line: "#d9dde3",
  /** `--fg-orange`, the accent bar. */
  accent: "#f0721e",
} as const;
