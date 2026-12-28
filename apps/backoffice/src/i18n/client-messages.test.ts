import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { messages } from "@fastgo/i18n";
import { BROWSER_GROUPS, clientMessages } from "./client-messages";

const SRC = path.resolve(import.meta.dirname, "..");
/** Its shared address fields and maps read the catalogue too. */
const UI = path.resolve(SRC, "../../../packages/ui/src");

const sources = [SRC, UI].flatMap((root) =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, code: readFileSync(path.join(root, file), "utf8") })),
);
/** A name, or a template that starts with the group: `backoffice.drivers.${step}`. */
const LITERAL = /useTranslations(?:<[^>]*>)?\(\s*["`]([A-Za-z]+)["`.]/g;

// `useTranslations` is the only way browser code reads a text; `getTranslations` runs on the server.
describe("texts sent to the browser", () => {
  it("every component names the group it reads, so the check below sees it", () => {
    const unnamed = sources.filter(
      ({ code }) =>
        (code.match(/useTranslations(?:<[^>]*>)?\(/g) ?? []).length !==
        [...code.matchAll(LITERAL)].length,
    );
    expect(unnamed.map(({ file }) => file)).toEqual([]);
  });

  it("the groups sent are those the components ask for, no more and no less", () => {
    const asked = new Set(
      sources.flatMap(({ code }) => [...code.matchAll(LITERAL)].map((m) => m[1])),
    );
    expect([...asked].sort()).toEqual([...BROWSER_GROUPS]);
    expect(Object.keys(clientMessages(messages.fr))).toEqual([...BROWSER_GROUPS]);
  });
});
