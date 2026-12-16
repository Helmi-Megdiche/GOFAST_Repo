import { describe, expect, it } from "vitest";
import { pickLocale } from "./messages.ts";

describe("GH-212 R901 R902: pickLocale (Accept-Language)", () => {
  it.each([
    [undefined, "fr"],
    ["", "fr"],
    ["de", "fr"],
    ["ar-TN", "ar"],
    ["de-DE, ar-TN;q=0.8", "ar"],
    ["en;q=0.1, ar", "ar"],
    ["en-GB,fr;q=0.9", "en"],
    ["fr;q=0.5, en;q=0.5", "fr"],
    ["ar;q=0, en;q=0.2", "en"],
    ["ar;q=abc, en", "en"],
    ["EN", "en"],
    [",,;;q=,", "fr"],
    ["ar;q", "ar"],
    ["*", "fr"],
  ])("%s gives %s", (header, want) => {
    expect(pickLocale(header)).toBe(want);
  });
});
