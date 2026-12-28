/**
 * The names, in one place. The catalogs write `__BRAND__`, `__BRAND_SHORT__`, `__BRAND_DRIVER__` and
 * `__BRAND_COMPANY__`; the modules `./fr`, `./en` and `./ar` put the names in, so nobody reads the JSON files directly.
 * The product is "Apex Delivery": "Express" is one of its services (Helmi, 28 Dec 2026). The company keeps its full name.
 * French and English articles are written for a vowel ("d'__BRAND__", "an __BRAND__"): read them again if the next
 * name starts with a consonant. The static files that cannot read this one (names of the two
 * phone apps) are held to it by `brand.test.ts`; the wordmark is drawn, so it is redrawn by hand.
 */
export const BRAND = {
  /** Page titles, sentences of the website, legal pages, e-mails. */
  name: "Apex Delivery",
  /** For narrow places: buttons, SMS, notifications, staff and driver screens, phone icon. Today the same name. */
  short: "Apex Delivery",
  /** The drivers' app, under its icon. */
  driverApp: "Apex Livreur",
  /** The company itself: who issues an invoice, a receipt or a credit note, and legal texts. */
  company: "Apex Express Delivery",
  /** Alphanumeric SMS sender: letters and digits, 11 at most. PROVISIONAL, for the real provider when one is chosen. */
  smsSender: "ApexDeliver",
} as const;

const TOKENS: Readonly<Record<string, string>> = {
  __BRAND__: BRAND.name,
  __BRAND_SHORT__: BRAND.short,
  __BRAND_DRIVER__: BRAND.driverApp,
  __BRAND_COMPANY__: BRAND.company,
};

/** A text with the names in place of their marks. */
export const brandText = (text: string): string =>
  text.replace(/__BRAND(?:_[A-Z]+)?__/g, (token) => TOKENS[token] ?? token);

/** A catalog, or a part of one, with the names in place. */
export function withBrand<T>(texts: T): T {
  if (typeof texts === "string") return (texts.includes("__BRAND") ? brandText(texts) : texts) as T;
  if (Array.isArray(texts)) return texts.map((text: unknown) => withBrand(text)) as T;
  if (texts === null || typeof texts !== "object") return texts;
  return Object.fromEntries(
    Object.entries(texts).map(([key, value]) => [key, withBrand<unknown>(value)]),
  ) as T;
}
