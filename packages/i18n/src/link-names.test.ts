import { describe, expect, it } from "vitest";
import { locales, messages } from "./index";

// WCAG 2.5.3 (label in name): a control's accessible name holds the text it shows.
const PAIRS: [group: string, shown: string, named: string][] = [
  ["account.home", "seeDetail", "seeDetailOf"],
  ["orders.list", "view", "viewOf"],
  ["orders.list", "track", "trackOf"],
  ["invoices.list", "view", "viewOf"],
  ["claims.list", "open", "openOf"],
];

describe.each(locales)("%s: the names of the links in the lists", (locale) => {
  it.each(PAIRS)("%s.%s is in %s", (group, shown, named) => {
    let texts: unknown = messages[locale];
    for (const key of group.split(".")) texts = (texts as Record<string, unknown>)[key];
    const found = texts as Record<string, string>;
    expect(found[named]!.toLowerCase()).toContain(found[shown]!.toLowerCase());
  });
});
