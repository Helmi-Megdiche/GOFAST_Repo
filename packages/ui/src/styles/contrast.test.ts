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
  ["placeholder", ["surface", "fill-subtle"]],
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
  ["on-nav-current", ["nav-current"]],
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

/**
 * The moving background of the website (apps/web/src/app/backdrop.css): the text that stands on the page itself, over a street, inside
 * the strongest point of a glow, and with the brightest point of a light right behind it. Text on a card never meets it.
 * Two lights that cross are not counted: 6 px by 6 px, for a fraction of a second. The colours are the list of packages/config/e2e/bare-text.ts.
 */
describe.each([
  ["light", css.slice(0, css.indexOf('\n  [data-theme="dark"]'))],
  ["dark", css.slice(css.indexOf('\n  [data-theme="dark"]'))],
] as const)("BG1 text over the moving background, %s mode", (mode, text) => {
  const tokens = MODES[mode];
  const mix = (under: string, over: number[], alpha: number) =>
    `#${[1, 3, 5]
      .map((at, i) =>
        Math.round(parseInt(under.slice(at, at + 2), 16) * (1 - alpha) + over[i]! * alpha)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("")}`;
  const glow = (name: string) => {
    const found = new RegExp(`--fg-${name}: rgb\\((\\d+) (\\d+) (\\d+) / ([\\d.]+)\\)`).exec(text);
    if (!found) throw new Error(`no token ${name}`);
    return found.slice(1).map(Number);
  };
  const backdrop = readFileSync(
    path.join(import.meta.dirname, "../../../../apps/web/src/app/backdrop.css"),
    "utf8",
  );
  const alpha = Number(/--bk-text: ([\d.]+);/.exec(backdrop)?.[1]);
  const light = [1, 3, 5].map((at) => parseInt(tokens["street-light"]!.slice(at, at + 2), 16));

  it.each(["ink", "street-muted", "street-link", "street-success", "danger"])("%s", (front) => {
    for (const name of ["street-warm", "street-cool"]) {
      const [r, g, b, a] = glow(name);
      const street = mix(tokens["street"]!, [r!, g!, b!], a!);
      expect(ratio(tokens[front]!, street)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(tokens[front]!, mix(street, light, alpha))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

it("the browser bar in dark mode is the dark --fg-inverse", () => {
  expect(PWA_THEME_COLOR_DARK).toBe(MODES.dark["inverse"]);
});
