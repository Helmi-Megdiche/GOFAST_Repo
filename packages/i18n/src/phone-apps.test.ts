import { describe, expect, it } from "vitest";
import { messages as client } from "./client";
import { messages as driver } from "./driver";
import { locales, messages } from "./index";

// The lists are written once for each language: a line copied from another one compiles, and shows here.
describe.each([
  ["driver", driver],
  ["client", client],
])("the texts carried by the %s app", (_, carried) => {
  it.each(locales)("%s: the groups of that language, names in place", (locale) => {
    const groups = Object.keys(carried.fr);
    expect(groups.length).toBeGreaterThan(4);
    expect(carried[locale]).toEqual(
      Object.fromEntries(
        Object.entries(messages[locale]).filter(([group]) => groups.includes(group)),
      ),
    );
  });
});
