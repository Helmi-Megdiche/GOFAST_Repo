import { describe, expect, it } from "vitest";
import { directionOf, visualRuns } from "./bidi.ts";

// INV7 (ESP-05, R901): pdfkit draws left to right, so the runs come out in the order they are seen.
const seen = (text: string, base: "ltr" | "rtl") => visualRuns(text, base).map((r) => r.text);

describe("ESP-05 R901: visual runs", () => {
  it("R901: French stays one latin run", () => {
    expect(visualRuns("Facture FAC-2026-0000001", "ltr")).toEqual([
      { text: "Facture FAC-2026-0000001", font: "latin" },
    ]);
  });

  it("R901: in Arabic the invoice number stays left to right, left of the Arabic words before it", () => {
    expect(seen("فاتورة رقم FAC-2026-0000001", "rtl")).toEqual([
      "FAC-2026-0000001",
      " ",
      "رقم",
      " ",
      "فاتورة",
    ]);
  });

  it("R901: an amount keeps its digits and unit order inside an isolate, and the isolates are not drawn", () => {
    const runs = visualRuns("المجموع \u20669,520\u00a0TND\u2069", "rtl");
    expect(runs.map((r) => r.text)).toEqual(["9,520\u00a0TND", " ", "المجموع"]);
    expect(runs.map((r) => r.font)).toEqual(["latin", "arabic", "arabic"]);
  });

  it("R901: brackets around an Arabic placeholder are mirrored once", () => {
    expect(seen("[العنوان]", "rtl")).toEqual(["[", "العنوان", "]"]);
  });

  it("R901: free text takes the direction of its first strong letter", () => {
    expect(directionOf("Rue Ibn Khaldoun", "rtl")).toBe("ltr");
    expect(directionOf("نهج ابن خلدون", "ltr")).toBe("rtl");
    expect(directionOf("12, 34", "rtl")).toBe("rtl");
  });
});
