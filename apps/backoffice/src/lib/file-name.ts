import { BRAND } from "@fastgo/i18n/brand";

/**
 * The name a file is sent with. The proxy's firewall (Coraza CRS rule 920120) answers 403, with no
 * contract body, to a multipart file name holding `'`, `;` or `=`. `"` and control characters go too.
 * The screen keeps showing the person's own name.
 */
export const wireName = (name: string): string =>
  name.replace(/'/g, "’").replace(/[;="\p{Cc}]/gu, "_");

/** The start of every file the back office names itself: the product's name, never the working name. */
export const FILE_PREFIX = BRAND.name.toLowerCase().replace(/\s+/g, "-");
