import { describe, expect, it } from "vitest";
import { csvAmount, toCsv } from "./csv";
import { errorsCsv, lineErrorKeys } from "./import-errors";
import { allPayouts, payoutsCsv } from "./payout-export";
import { mockPayouts } from "./fixtures/merchant-money";
import type { Session } from "./session";

describe("CSV downloads", () => {
  it("PRO-02: a BOM, semicolons, CRLF and quotes", () => {
    expect(toCsv([["a", 'b;"c"'], ["d\ne"]])).toBe('\uFEFFa;"b;""c"""\r\n"d\ne"\r\n');
  });

  it.each(["=1+1", "+216", "-2", "@x", "\tx", "\n=1"])(
    "PRO-02: %j is not run as a formula",
    (value) => {
      // A leading line break gets a second apostrophe: a spreadsheet may cut the cell there.
      expect(toCsv([[value]])).toContain(`'${value.replace("\n=", "\n'=")}`);
    },
  );

  it("PRO-04: amounts are dinars with 3 decimals, built from the digits", () => {
    expect(csvAmount(1_152_005, "fr")).toBe("1152,005");
    expect(csvAmount(5, "en")).toBe("0.005");
    expect(csvAmount(-1_000, "ar")).toBe("-1.000");
  });

  it("PRO-02: one row per error; an unknown column or reason gets the general words", () => {
    const line = {
      line: 4,
      status: "refused" as const,
      recipient_name: "Test",
      city: null,
      price_millimes: null,
      order_id: null,
      tracking_number: null,
      errors: [
        { name: "phone", reason: "invalid" },
        { name: "later", reason: "later" },
      ],
    };
    expect(lineErrorKeys(line.errors[1]!)).toEqual({ column: "unknown", reason: "unknown" });
    const csv = errorsCsv([line], ["h"], (error) => [error.name, error.reason]);
    expect(csv.split("\r\n").slice(1, 3)).toEqual(["4;Test;;phone;invalid", "4;Test;;later;later"]);
  });

  it("BOR8: a line refused because the company is suspended has its own words", () => {
    expect(lineErrorKeys({ name: "order", reason: "accountSuspended" })).toEqual({
      column: "order",
      reason: "accountSuspended",
    });
  });

  it("PRO-04: the export follows every cursor", async () => {
    const [a, b] = mockPayouts("acc-merchant-validated").items;
    const seen: (string | undefined)[] = [];
    const all = await allPayouts(
      {
        payouts: async (_session, cursor) => {
          seen.push(cursor);
          return cursor ? { items: [b!], next_cursor: null } : { items: [a!], next_cursor: "p2" };
        },
      },
      {} as Session,
    );
    expect(seen).toEqual([undefined, "p2"]);
    expect(payoutsCsv(all, ["h"], (s) => s, "fr").split("\r\n")).toHaveLength(4);
  });
});

describe("PRO-02: the template's example line", () => {
  it("has its own words", () => {
    expect(lineErrorKeys({ name: "name", reason: "exampleLine" }).reason).toBe("exampleLine");
  });
});
