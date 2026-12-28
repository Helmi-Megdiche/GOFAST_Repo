import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { brandText, messages } from "@fastgo/i18n";
import { strToU8, zipSync, type Zippable } from "fflate";

/**
 * PRO-08: the WordPress plugin as the zip a merchant uploads (Extensions > Add > Upload). The files
 * of `pluginDir` with the product's name put in, plus the address of this site and the French and Arabic words of the plugin, taken
 * from the `woocommercePlugin` catalog. Node only: apps/web calls it while it builds.
 */

/** The folder of the plugin inside the zip, and its text domain. */
const SLUG = "gofast-delivery";
const MAIN_FILE = `${SLUG}.php`;
const PLACEHOLDER = "__GOFAST_SITE_URL__";
const NAMESPACE = "woocommercePlugin";
/** The files that write the product's name as `__BRAND__` and `__BRAND_SHORT__` (packages/i18n/src/brand.ts). */
const TEXT = /\.(php|txt)$/;

/** Zip dates are local fields, so a date built from fields gives the same bytes in every time zone. */
const fixedDate = () => new Date(2026, 0, 1, 0, 0, 0);

/**
 * https anywhere, or http on localhost. No quote, backslash, space or other character that could end
 * the PHP single-quoted string the address is written into.
 */
const SITE_URL = /^(https:\/\/[A-Za-z0-9.-]+|http:\/\/localhost)(:\d{1,5})?(\/[A-Za-z0-9._~-]+)*$/;

export type Catalog = { readonly [key: string]: string | Catalog };

function checkedSiteUrl(value: string): string {
  const url = value.replace(/\/+$/, "");
  if (!SITE_URL.test(url)) {
    throw new Error(`Refused site URL (https://, or http://localhost): ${JSON.stringify(value)}`);
  }
  return url;
}

/** A PHP single-quoted string: only the backslash and the quote are escaped. */
const php = (value: string) => `'${value.replace(/[\\']/g, "\\$&")}'`;

/** English text -> the text at the same catalog path in the other language. */
function pairs(source: Catalog, target: Catalog, found: Map<string, string>, at: string) {
  for (const [key, english] of Object.entries(source)) {
    const where = `${at}.${key}`;
    const translated = target[key];
    if (typeof english !== "string") {
      if (typeof translated !== "object") throw new Error(`Missing translation: ${where}`);
      pairs(english, translated, found, where);
      continue;
    }
    if (typeof translated !== "string") throw new Error(`Missing translation: ${where}`);
    const earlier = found.get(english);
    if (earlier !== undefined && earlier !== translated) {
      // gettext knows the English text only, so it could show one translation in the other place.
      throw new Error(`Two translations of the same English text: ${where}`);
    }
    found.set(english, translated);
  }
}

/** A WordPress `.l10n.php` translation file (WordPress 6.5 and newer). */
export function l10nFile(english: Catalog, translated: Catalog): string {
  const found = new Map<string, string>();
  pairs(english, translated, found, NAMESPACE);
  const lines = [...found].map(([source, text]) => `${php(source)}=>${php(text)},\n`);
  return `<?php\nreturn ['domain'=>${php(SLUG)},'messages'=>[\n${lines.join("")}]];\n`;
}

/** Relative paths (with `/`) of every file, dotfiles and dot folders left out. */
function files(dir: string, prefix = ""): string[] {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".")) return [];
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return files(dir, relative);
    return entry.isFile() ? [relative] : [];
  });
}

function withSiteUrl(source: string, siteUrl: string): string {
  const parts = source.split(PLACEHOLDER);
  if (parts.length !== 2) {
    throw new Error(
      `${MAIN_FILE} must hold ${PLACEHOLDER} exactly once, found ${parts.length - 1}`,
    );
  }
  return parts.join(siteUrl);
}

export function pluginZip({
  pluginDir,
  siteUrl,
}: {
  pluginDir: string;
  siteUrl: string;
}): Uint8Array {
  const url = checkedSiteUrl(siteUrl);
  const content = new Map<string, Uint8Array>(
    files(pluginDir).map((file) => {
      const source = readFileSync(path.join(pluginDir, file));
      return [file, TEXT.test(file) ? strToU8(brandText(source.toString("utf8"))) : source];
    }),
  );
  const main = content.get(MAIN_FILE);
  if (!main) throw new Error(`${MAIN_FILE} is missing from ${pluginDir}`);
  content.set(MAIN_FILE, strToU8(withSiteUrl(new TextDecoder().decode(main), url)));
  // The catalog type has no index signature; its values are strings and nested objects.
  const catalog = (locale: keyof typeof messages) =>
    (messages[locale] as unknown as Record<string, Catalog>)[NAMESPACE] ?? {};
  for (const locale of ["fr", "ar"] as const) {
    content.set(`languages/${locale}.l10n.php`, strToU8(l10nFile(catalog("en"), catalog(locale))));
  }
  const entries: Zippable = {};
  for (const file of [...content.keys()].sort()) {
    entries[`${SLUG}/${file}`] = [content.get(file)!, { mtime: fixedDate() }];
  }
  return zipSync(entries);
}
