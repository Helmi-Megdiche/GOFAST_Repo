import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { THEME_SCRIPT } from "@fastgo/ui";

it("T35 index.html holds the theme script of packages/ui, before the app", () => {
  const html = readFileSync(path.join(import.meta.dirname, "../index.html"), "utf8");
  expect(html).toContain(`<script>${THEME_SCRIPT}</script>\n  </head>`);
});
