import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PRINT_COLORS } from "./print-colors";
import { PWA_BACKGROUND_COLOR, PWA_THEME_COLOR } from "./pwa-colors";

const tokens = readFileSync(path.join(import.meta.dirname, "styles/tokens.css"), "utf8");

/** The light `:root { ... }` block: from `:root` to its closing brace (the dark theme comes after). */
const rootStart = tokens.search(/:root\s*\{/);
const root = tokens.slice(rootStart, tokens.indexOf("}", rootStart));

/** Value of a variable declared in that block. */
function lightToken(name: string): string {
  const value = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`).exec(root)?.[1];
  if (!value) throw new Error(`${name} not found in the :root block of tokens.css`);
  return value.toLowerCase();
}

describe("PWA colors follow the design tokens", () => {
  it("theme color is --fg-navy", () => {
    expect(PWA_THEME_COLOR.toLowerCase()).toBe(lightToken("--fg-navy"));
  });

  it("background color is --fg-page", () => {
    expect(PWA_BACKGROUND_COLOR.toLowerCase()).toBe(lightToken("--fg-page"));
  });

  it("the reader can fail: an unknown variable throws", () => {
    expect(() => lightToken("--fg-does-not-exist")).toThrow();
  });
});

describe("print colors follow the design tokens (INV7)", () => {
  it.each([
    ["ink", "--fg-ink"],
    ["muted", "--fg-muted"],
    ["line", "--fg-line"],
    ["accent", "--fg-orange"],
  ] as const)("%s is %s", (key, token) => {
    expect(PRINT_COLORS[key].toLowerCase()).toBe(lightToken(token));
  });
});
