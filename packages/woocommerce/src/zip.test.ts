import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { messages } from "@fastgo/i18n";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { l10nFile, pluginZip, type Catalog } from "./zip";

const MAIN = "<?php\ndefine('GOFAST_SITE_URL', '__GOFAST_SITE_URL__');\n";
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gofast-plugin-"));
  mkdirSync(path.join(dir, "includes"));
  mkdirSync(path.join(dir, ".cache"));
  writeFileSync(path.join(dir, "gofast-delivery.php"), MAIN);
  writeFileSync(path.join(dir, "readme.txt"), "read me");
  writeFileSync(path.join(dir, "includes", "b.php"), "<?php // b");
  writeFileSync(path.join(dir, "includes", "a.php"), "<?php // a");
  writeFileSync(path.join(dir, ".env"), "no");
  writeFileSync(path.join(dir, ".cache", "x"), "no");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const zip = (siteUrl = "https://gofast.example") => pluginZip({ pluginDir: dir, siteUrl });
const text = (bytes: Uint8Array, file: string) =>
  strFromU8(unzipSync(bytes)[`gofast-delivery/${file}`]!);

describe("PRO-08 plugin zip", () => {
  it("holds every file under gofast-delivery/, sorted, with the translations and no dotfile", () => {
    expect(Object.keys(unzipSync(zip()))).toEqual(
      [
        "gofast-delivery.php",
        "includes/a.php",
        "includes/b.php",
        "languages/ar.l10n.php",
        "languages/fr.l10n.php",
        "readme.txt",
      ].map((file) => `gofast-delivery/${file}`),
    );
    expect(text(zip(), "includes/a.php")).toBe("<?php // a");
  });

  it("writes the site address, without a trailing slash, in place of the placeholder", () => {
    expect(text(zip("https://gofast.example/"), "gofast-delivery.php")).toBe(
      MAIN.replace("__GOFAST_SITE_URL__", "https://gofast.example"),
    );
    expect(text(zip("http://localhost:3000"), "gofast-delivery.php")).toContain(
      "'http://localhost:3000'",
    );
  });

  it("refuses a placeholder that is not there exactly once", () => {
    for (const source of ["<?php", MAIN + MAIN]) {
      writeFileSync(path.join(dir, "gofast-delivery.php"), source);
      expect(() => zip()).toThrow("exactly once");
    }
    rmSync(path.join(dir, "gofast-delivery.php"));
    expect(() => zip()).toThrow("missing");
  });

  it.each([
    "",
    "gofast.example",
    "http://gofast.example",
    "http://localhost.evil.example",
    "ftp://gofast.example",
    "https://gofast.example/'; phpinfo(); //",
    "https://gofast.example/a\\",
    "https://gofast.example\n",
    "https://user@gofast.example",
    "https://gofast.example?x=1",
  ])("refuses the site address %j", (siteUrl) => {
    expect(() => zip(siteUrl)).toThrow("Refused site URL");
  });

  it("gives the same bytes each time", () => {
    expect(Buffer.from(zip()).equals(Buffer.from(zip()))).toBe(true);
  });

  it("takes the words from the woocommercePlugin catalog", () => {
    const file = text(zip(), "languages/fr.l10n.php");
    expect(file.startsWith("<?php\nreturn ['domain'=>'gofast-delivery','messages'=>[")).toBe(true);
    const catalog = (locale: "en" | "fr") =>
      (messages[locale] as unknown as Record<string, Catalog>).woocommercePlugin!;
    expect(file).toBe(l10nFile(catalog("en"), catalog("fr")));
    expect(file).toContain("=>");
  });
});

describe("l10n file", () => {
  it("escapes quotes and backslashes and reads nested keys", () => {
    expect(l10nFile({ a: { b: "It's a \\ here" } }, { a: { b: "L'ici \\" } })).toBe(
      "<?php\nreturn ['domain'=>'gofast-delivery','messages'=>[\n'It\\'s a \\\\ here'=>'L\\'ici \\\\',\n]];\n",
    );
  });

  it("keeps one line for a repeated text with one translation", () => {
    const file = l10nFile({ a: "Save", b: "Save" }, { a: "Enregistrer", b: "Enregistrer" });
    expect(file.match(/'Save'/g)).toHaveLength(1);
  });

  it("refuses two translations of the same English text", () => {
    expect(() => l10nFile({ a: "Order", b: "Order" }, { a: "Commande", b: "Commander" })).toThrow(
      "Two translations",
    );
  });

  it("refuses a missing translation", () => {
    expect(() => l10nFile({ a: "Order" }, {})).toThrow("Missing translation");
  });
});
