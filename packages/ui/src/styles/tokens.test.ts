import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(path.join(import.meta.dirname, "tokens.css"), "utf8");
const [light = "", dark = ""] = css.split('[data-theme="dark"] {');
const value = (block: string, name: string) =>
  new RegExp(`--fg-${name}: ([^;]+);`).exec(block)?.[1];

describe("ESP-07 the dark colours (X3)", () => {
  it("a chosen filter is not orange: orange is for the action of the page", () => {
    expect(value(dark, "selected")).toBeDefined();
    expect(value(dark, "selected")).not.toBe(value(light, "orange"));
    expect(value(dark, "selected-edge")).not.toBe(value(dark, "selected"));
  });

  it("the main card is a surface with an orange edge, not navy on an almost navy page", () => {
    expect(value(dark, "hero")).toBe(value(dark, "surface"));
    expect(value(dark, "hero-edge")).toBe(value(dark, "orange-border"));
  });

  it("a shadow becomes a line, and the scrim is black: navy would lighten a dark page", () => {
    expect(value(dark, "shadow-card")).toMatch(/^0 0 0 1px /);
    expect(value(dark, "scrim")).toMatch(/^rgb\(0 0 0 /);
  });
});
