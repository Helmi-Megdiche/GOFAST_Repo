import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PWA_BACKGROUND_COLOR, PWA_THEME_COLOR } from "./pwa-colors";

const tokens = readFileSync(path.join(import.meta.dirname, "styles/tokens.css"), "utf8");

/** Value of a variable in the light `:root` block, the first declaration in the file. */
function lightToken(name: string): string {
  const value = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})\\b`).exec(tokens)?.[1];
  if (!value) throw new Error(`${name} not found in tokens.css`);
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
