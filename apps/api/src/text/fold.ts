import { cleanFreeText } from "@fastgo/domain";

/**
 * Case, accents (Arabic marks included) and direction controls do not count: a name saved before SEC8 may still hold one, and what it is
 * compared with may too. Shared by the merchant import, the zone names it looks up and the payment names of a Shopify shop.
 */
export const fold = (s: string) =>
  cleanFreeText(s).normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();
