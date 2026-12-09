import { localeDir, messages, type Locale } from "@fastgo/i18n";
import { PWA_BACKGROUND_COLOR, PWA_THEME_COLOR } from "@fastgo/ui";

export type ManifestStrings = { name: string; shortName: string; description: string };

export type ManifestIcon = {
  src: string;
  sizes: string;
  type: "image/png";
  purpose: "any" | "maskable";
};

export type WebAppManifest = {
  id: string;
  scope: string;
  start_url: string;
  lang: Locale;
  dir: "ltr" | "rtl";
  display: "standalone";
  name: string;
  short_name: string;
  description: string;
  theme_color: string;
  background_color: string;
  icons: ManifestIcon[];
};

/**
 * TEMP icons, made from the logo box mark until Helmi sends the real app icon. Replace the files in
 * `public/brand/` (same names and sizes) and nothing here changes. The maskable one keeps the mark
 * inside the 60 % safe zone.
 */
const ICONS: ManifestIcon[] = [
  { src: "/brand/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
  { src: "/brand/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
  { src: "/brand/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
];

/** Names (`pwa.*`) and description (the site's `meta.description`) of the manifest in one language. */
export function manifestStrings(locale: Locale): ManifestStrings {
  const { name, shortName } = messages[locale].pwa;
  return { name, shortName, description: messages[locale].meta.description };
}

/**
 * Web App Manifest of one language (FE-13). Each language is its own app: scope and id are
 * `/<locale>/`, so an app installed from `/ar/` stays in Arabic. Pure: no I/O.
 */
export function buildManifest(locale: Locale, strings: ManifestStrings): WebAppManifest {
  return {
    id: `/${locale}/`,
    scope: `/${locale}/`,
    start_url: `/${locale}/compte`,
    lang: locale,
    dir: localeDir(locale),
    display: "standalone",
    name: strings.name,
    short_name: strings.shortName,
    description: strings.description,
    theme_color: PWA_THEME_COLOR,
    background_color: PWA_BACKGROUND_COLOR,
    icons: ICONS.map((icon) => ({ ...icon })),
  };
}
