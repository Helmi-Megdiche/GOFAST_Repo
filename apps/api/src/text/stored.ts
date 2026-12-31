import { cleanFreeText } from "@fastgo/domain";

/**
 * SEC8: a text that comes from a shop or a file, not through a body of the contract, as it is stored: no NUL (PostgreSQL refuses it), the
 * rule of a typed text, trimmed, at most `max` characters. NUL goes first: the marks on its two sides then count as one run.
 */
export const storedText = (text: string, max: number): string =>
  Array.from(
    cleanFreeText(text.replaceAll("\0", ""))
      .trim()
      .slice(0, 2 * max),
  )
    .slice(0, max)
    .join("");
