import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PWA_THEME_COLOR_DARK } from "../pwa-colors";

const css = readFileSync(path.join(import.meta.dirname, "tokens.css"), "utf8");
const block = (selector: string) => {
  const start = css.indexOf("{", css.indexOf(selector));
  return Object.fromEntries(
    [
      ...css.slice(start, css.indexOf("}", start)).matchAll(/--fg-([\w-]+):\s*(#[0-9a-f]{6})/gi),
    ].map((match) => [match[1]!, match[2]!]),
  );
};
const light = block('\n[data-theme="light"]');
const MODES = { light, dark: { ...light, ...block('\n  [data-theme="dark"]') } };

/** WCAG 2.2 relative luminance and contrast ratio. */
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((at) => {
    const value = parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
};
const ratio = (a: string, b: string) => {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (high! + 0.05) / (low! + 0.05);
};

const GROUNDS = ["surface", "page", "fill-subtle"];
/** Text on its background: 4.5 to 1. */
const TEXT: [string, string[]][] = [
  ["ink", [...GROUNDS, "fill", "neutral-light", "orange-light", "orange-tint", "danger-tint"]],
  ["muted", [...GROUNDS, "orange-tint", "danger-tint"]],
  ["placeholder", ["surface"]],
  ["orange-dark", [...GROUNDS, "orange-light"]],
  ["success", ["surface", "success-light"]],
  ["warning", ["surface", "warning-light"]],
  ["info-dark", ["surface", "info-light"]],
  ["danger", ["surface", "page", "danger-light", "danger-tint"]],
  ["alert-success", ["success-light"]],
  ["alert-warning", ["warning-light"]],
  ["alert-info", ["info-light"]],
  ["alert-error", ["danger-light"]],
  ["on-inverse", ["inverse", "inverse-deep"]],
  ["on-inverse-muted", ["inverse", "inverse-deep"]],
  ["accent-on-inverse", ["inverse"]],
  ["on-selected", ["selected"]],
  ["white", ["solid", "sidebar"]],
  ["navy-deep", ["orange", "orange-hover"]],
  ["surface", ["ink"]],
  ["google-ink", ["google", "google-hover"]],
];
/** Focus rings, chart bars, dots and icons on theirs: 3 to 1. Orange is left out: 2.9 on white is the brand's own (light mode). */
const MARKS: [string, string[]][] = [
  ["info-dark", GROUNDS],
  ["orange-dark", GROUNDS],
  ["accent-on-inverse", ["inverse", "inverse-deep"]],
  ["bar", ["surface", "fill"]],
  ["bar-past", ["surface"]],
  ["success", ["surface", "fill", "map"]],
  ["warning", ["surface", "fill", "map"]],
  ["danger", ["surface", "fill", "map"]],
  ["info", ["surface"]],
  ["ink", ["map"]],
];

describe.each(Object.entries(MODES))("T35 contrast of the tokens, %s mode", (_, tokens) => {
  const pairs = (list: [string, string[]][]) =>
    list.flatMap(([front, backs]) => backs.map((back) => [front, back] as const));
  const between = (front: string, back: string) => {
    if (!tokens[front] || !tokens[back]) throw new Error(`no token ${front} or ${back}`);
    return ratio(tokens[front], tokens[back]);
  };
  it.each(pairs(TEXT))("text %s on %s", (front, back) => {
    expect(between(front, back)).toBeGreaterThanOrEqual(4.5);
  });
  it.each(pairs(MARKS))("mark %s on %s", (front, back) => {
    expect(between(front, back)).toBeGreaterThanOrEqual(3);
  });
});

it("the browser bar in dark mode is the dark --fg-inverse", () => {
  expect(PWA_THEME_COLOR_DARK).toBe(MODES.dark["inverse"]);
});
