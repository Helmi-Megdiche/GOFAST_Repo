import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { brandText, messages } from "@fastgo/i18n";
import { describe, expect, it } from "vitest";

const PLUGIN = path.resolve(import.meta.dirname, "../plugin");

/** The first argument of every translation call of the plugin. */
const inPhp = () =>
  readdirSync(PLUGIN, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".php"))
    .flatMap((file) => [
      ...readFileSync(path.join(PLUGIN, file), "utf8").matchAll(
        /\b(?:esc_html_e|esc_html__|esc_attr_e|esc_attr__|_e|__)\(\s*'((?:[^'\\]|\\.)*)',\s*'gofast-delivery'/g,
      ),
    ])
    .map((match) => brandText(match[1]!.replace(/\\(['\\])/g, "$1")));

const leaves = (value: unknown): string[] =>
  typeof value === "string" ? [value] : Object.values(value as object).flatMap(leaves);

describe("PRO-08 the texts of the plugin", () => {
  it("are the English texts of the woocommercePlugin catalog, all of them and no other", () => {
    expect([...new Set(inPhp())].sort()).toEqual(
      [...new Set(leaves(messages.en.woocommercePlugin))].sort(),
    );
  });

  it("are always written in a call this test reads", () => {
    const calls = readdirSync(PLUGIN, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".php"))
      .map((file) => readFileSync(path.join(PLUGIN, file), "utf8").split("'gofast-delivery'"))
      .reduce((sum, parts) => sum + parts.length - 1, 0);
    // the four others: the slug of the page, the domain given to load_textdomain, the source of the log and the id of the box
    expect(calls - inPhp().length).toBe(4);
  });
});
