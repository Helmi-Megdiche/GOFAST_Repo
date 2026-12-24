import { describe, expect, it } from "vitest";
import type { LineForm } from "./price-grids";
import { canSimulateGrid, raiseBase, simulationContent } from "./price-simulation";

const line = (service: LineForm["service"], base: string, zoneId = ""): LineForm => ({
  service,
  zoneId,
  base,
  packaging: "0,500",
});
const LINES = [line("express", "6,000"), line("standard", "4,000"), line("standard", "4,005", "z")];
const bases = (percent: string, lines = LINES) => {
  const out = raiseBase(lines, "standard", percent, "fr");
  return out.ok ? out.lines.map((l) => l.base) : out.error;
};

describe("BO-14 who simulates", () => {
  it("is who prepares or approves a grid", () => {
    expect(
      (["operations", "admin", "management", "accountant", "agent"] as const).map(canSimulateGrid),
    ).toEqual([true, true, true, false, false]);
  });
});

describe("BO-14 a percentage on the base of one service", () => {
  it("changes every line of the service and nothing else", () => {
    const out = raiseBase(LINES, "standard", "10", "fr");
    expect(out).toEqual({
      ok: true,
      lines: [
        LINES[0],
        { ...LINES[1], base: "4,400" },
        // 4005 * 1.1 = 4405.5, to the nearest millime.
        { ...LINES[2], base: "4,406" },
      ],
    });
  });
  it("lowers, takes one decimal with a comma, a point or Arabic digits", () => {
    expect(bases("-10")).toEqual(["6,000", "3,600", "3,605"]);
    expect(bases("−10")).toEqual(["6,000", "3,600", "3,605"]);
    expect(bases("2,5")).toEqual(["6,000", "4,100", "4,105"]);
    expect(bases("+2.5")).toEqual(["6,000", "4,100", "4,105"]);
    expect(bases("١٠")).toEqual(["6,000", "4,400", "4,406"]);
    expect(bases("٢٫٥")).toEqual(["6,000", "4,100", "4,105"]);
  });
  it("takes above -100 up to 1000", () => {
    expect(bases("-99,9")).toEqual(["6,000", "0,004", "0,004"]);
    expect(bases("1000")).toEqual(["6,000", "44,000", "44,055"]);
    for (const bad of ["", "abc", "-100", "1000,1", "2,55", "10%", "1e2", "--5"])
      expect(bases(bad), bad).toBe("percent");
  });
  it("refuses a base that cannot be read, and leaves other services alone", () => {
    expect(bases("10", [line("standard", "abc")])).toBe("base");
    expect(bases("10", [line("standard", "")])).toBe("base");
    expect(bases("10", [line("express", "abc")])).toEqual(["abc"]);
  });
  it("writes the amounts in the language of the page", () => {
    const out = raiseBase([line("standard", "1,000.000")], "standard", "10", "en");
    expect(out.ok && out.lines[0]!.base).toBe("1,100.000");
  });
});

describe("BO-14 the content to simulate", () => {
  const fees = { distance: "", weightKg: "", perKg: "", fragile: "" };
  it("needs no start date, and is null while a field is wrong", () => {
    expect(
      simulationContent({ lines: [line("express", "6")], fees }, null, "fr", "2026-12-24"),
    ).toEqual({
      prices: [{ service: "express", zone_id: null, base_millimes: 6000, packaging_millimes: 500 }],
    });
    expect(
      simulationContent({ lines: [line("express", "x")], fees }, null, "fr", "2026-12-24"),
    ).toBeNull();
    expect(simulationContent({ lines: [], fees }, null, "fr", "2026-12-24")).toBeNull();
  });
  it("carries the contract and the fees", () => {
    const content = simulationContent(
      { lines: [line("express", "6")], fees: { ...fees, fragile: "1" } },
      "c1",
      "fr",
      "2026-12-24",
    );
    expect(content?.contract_id).toBe("c1");
    expect(content?.fees?.fragile_millimes).toBe(1000);
  });
});
