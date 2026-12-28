import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { locales, messages } from "@fastgo/i18n";
import { clientMessages, SERVER_ONLY_GROUPS } from "./client-messages";

const SRC = path.resolve(import.meta.dirname, "..");
/** /dev/ui has its own provider with the whole catalogue. */
const OWN_PROVIDER = path.join("components", "dev");

const sources = readdirSync(SRC, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
  .filter((file) => !file.startsWith(OWN_PROVIDER))
  .map((file) => ({ file, code: readFileSync(path.join(SRC, file), "utf8") }));

describe("texts sent to the browser", () => {
  it("leaves out the groups of the other apps and of the API, and nothing else", () => {
    for (const locale of locales) {
      const all = Object.keys(messages[locale]);
      const sent = Object.keys(clientMessages(messages[locale]));
      expect(all.filter((group) => !sent.includes(group)).sort()).toEqual([...SERVER_ONLY_GROUPS]);
    }
  });

  // `useTranslations` is the only way browser code reads a text; `getTranslations` runs on the server.
  it("no component asks for a group that is not sent", () => {
    const asked = sources.flatMap(({ file, code }) =>
      [...code.matchAll(/useTranslations\(\s*["'`]([A-Za-z]+)/g)].map((m) => ({
        file,
        group: m[1],
      })),
    );
    expect(asked.length).toBeGreaterThan(100);
    const left = new Set<string>(SERVER_ONLY_GROUPS);
    expect(asked.filter(({ group }) => group !== undefined && left.has(group))).toEqual([]);
  });

  it("every component names the group it reads, so the check above sees it", () => {
    const unnamed = sources
      .filter(({ code }) => /useTranslations\(\s*\)/.test(code))
      .map((s) => s.file);
    expect(unnamed).toEqual([]);
  });
});
