import { describe, expect, it } from "vitest";
import { isTaxNumber } from "./company";

describe("PRO-01 isTaxNumber", () => {
  it.each(["1234567A/M/000", "1234567/A/B/M/000", "0000000 A", " 1234567A ", "1".repeat(40)])(
    "takes %s",
    (text) => expect(isTaxNumber(text)).toBe(true),
  );
  it.each(["", "   ", "SANS CHIFFRE", "1234567<A>", "١٢٣٤٥٦٧", "1".repeat(41)])(
    "refuses %j",
    (text) => expect(isTaxNumber(text)).toBe(false),
  );
});
