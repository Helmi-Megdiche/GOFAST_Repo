import { describe, expect, it } from "vitest";
import {
  examplePdf,
  LABEL_FORMATS,
  labelCount,
  labelOrder,
  MAX_ORDERS,
  selection,
  toggle,
  toggleAll,
  type LabelOrder,
} from "./labels";

const order = (i: number, parcels = 1): LabelOrder => ({
  id: `id-${i}`,
  code: `FG-${i}`,
  name: "Amel B.",
  phone: "+21650000000",
  address: "Rue Exemple",
  city: "Tunis",
  parcels,
  barcode: `FG-${i}-1`,
});
const many = (n: number) => Array.from({ length: n }, (_, i) => order(i));

describe("PRO-06: the selection of the label screen", () => {
  it("PRO-06: only the parcels still to collect count, and an order with none is left out", () => {
    const base = { id: "a", code: "a", name: null, phone: null, address: null, city: null };
    const parcels = [
      { status: "canceled", barcode: "b-1" },
      { status: "to_collect", barcode: "b-2" },
      { status: "taken", barcode: "b-3" },
      { status: "to_collect", barcode: "b-4" },
    ];
    expect(labelOrder(base, parcels)).toMatchObject({ parcels: 2, barcode: "b-2" });
    expect(labelOrder(base, [{ status: "taken", barcode: "b" }])).toBeNull();
  });

  it("PRO-06: everything is ticked at first and the labels are the sum of the ticked parcels", () => {
    const orders = [order(1, 2), order(2, 5), order(3, 1)];
    const all = selection(orders, null);
    expect(all).toEqual(["id-1", "id-2", "id-3"]);
    expect(labelCount(orders, all)).toBe(8);
    const without = selection(orders, toggle(orders, null, "id-2"));
    expect(without).toEqual(["id-1", "id-3"]);
    expect(labelCount(orders, without)).toBe(3);
  });

  it("PRO-06: at most 50 orders, a 51st is refused until another is unticked", () => {
    const orders = many(53);
    expect(selection(orders, null)).toHaveLength(MAX_ORDERS);
    expect(toggle(orders, null, "id-52").has("id-52")).toBe(false);
    const freed = toggle(orders, null, "id-0");
    expect(toggle(orders, freed, "id-52").has("id-52")).toBe(true);
  });

  it("PRO-06: select all toggles, and an order that left the list is dropped", () => {
    const orders = many(3);
    const none = toggleAll(orders, null);
    expect(selection(orders, none)).toEqual([]);
    expect(selection(orders, toggleAll(orders, none))).toHaveLength(3);
    expect(selection(orders, new Set(["id-1", "gone"]))).toEqual(["id-1"]);
  });

  it("PRO-06: the mock page has the size of the format, in points", () => {
    expect(LABEL_FORMATS).toEqual(["a6", "thermal"]);
    expect(examplePdf("a6")).toContain("/MediaBox [0 0 298 420]");
    // 100 x 150 mm.
    expect(examplePdf("thermal")).toContain("/MediaBox [0 0 283.46 425.2]");
  });

  it.each(LABEL_FORMATS)("PRO-06: the %s mock file has a right cross-reference", (format) => {
    const pdf = examplePdf(format);
    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe("xref");
    const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n /gm)].map((m) => Number(m[1]));
    offsets.forEach((at, i) => expect(pdf.slice(at).startsWith(`${i + 1} 0 obj`)).toBe(true));
  });
});
