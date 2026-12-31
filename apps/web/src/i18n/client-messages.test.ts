import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { locales, messages } from "@fastgo/i18n";
import { clientMessages, SERVER_ONLY_GROUPS } from "./client-messages";

const WEB = path.resolve(import.meta.dirname, "..");
/** Its shared address fields read the catalog too. */
const UI = path.resolve(WEB, "../../../packages/ui/src");
/** /dev/ui has its own provider with the whole catalogue, the Shopify page (PRO-08) one with its texts. */
const OWN_PROVIDERS = [path.join("components", "dev"), path.join("components", "shopify")];

const read = (root: string) =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .filter((file) => !OWN_PROVIDERS.some((own) => file.startsWith(own)))
    .map((file) => ({ file, code: readFileSync(path.join(root, file), "utf8") }));

const sources = [...read(WEB), ...read(UI)];
const LITERAL = /useTranslations\(\s*"([A-Za-z]+)/g;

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
      [...code.matchAll(LITERAL)].map((m) => ({
        file,
        group: m[1],
      })),
    );
    expect(asked.length).toBeGreaterThan(100);
    const left = new Set<string>(SERVER_ONLY_GROUPS);
    expect(asked.filter(({ group }) => group !== undefined && left.has(group))).toEqual([]);
  });

  it("every component names the group it reads, so the check above sees it", () => {
    const unnamed = sources.filter(
      ({ code }) =>
        (code.match(/useTranslations\(/g) ?? []).length !== [...code.matchAll(LITERAL)].length,
    );
    // The one form of two pages: its prop lists the groups it may read.
    expect(unnamed.map(({ file }) => file)).toEqual([
      path.join("components", "account", "address-form.tsx"),
    ]);
    const prop = /namespace: ("[^;]+);/.exec(unnamed[0]?.code ?? "")?.[1] ?? "";
    const groups = [...prop.matchAll(/"([A-Za-z]+)/g)].map((m) => m[1]);
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.filter((g) => (SERVER_ONLY_GROUPS as readonly unknown[]).includes(g))).toEqual(
      [],
    );
  });
});
