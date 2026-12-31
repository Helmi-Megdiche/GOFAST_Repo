import type { Locale } from "@fastgo/i18n";

/**
 * PRO-08: what the Shopify admin opens. Pure: proxy.ts and the Content-Security-Policy read it.
 */

/** The permanent address of a shop, as Shopify writes it in `?shop=`. */
const SHOP = /^[a-z0-9][a-z0-9-]{0,60}\.myshopify\.com$/;

/** The shop, or null for anything else: this value goes into a security header. */
export const shopifyShop = (value: string | null | undefined): string | null =>
  value && SHOP.test(value) ? value : null;

/** The language of the Shopify admin (`ar`, `en-GB`...) as one of ours. */
export const shopifyLocale = (value: string | null | undefined): Locale =>
  value?.startsWith("ar") ? "ar" : value?.startsWith("en") ? "en" : "fr";
