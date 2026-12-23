import { messages } from "@fastgo/i18n";
import { describe, expect, it } from "vitest";
import { labelsModel, type LabelOrder } from "./model.ts";

// PRO-06 (P09): what each label says. Fake data only.
const parcel = (
  n: number,
  status = "to_collect",
  barcode: string | null = `FG-TEST-0001-${n}`,
) => ({
  id: `00000000-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`,
  barcode,
  status,
});
const order = (over: Partial<LabelOrder> = {}): LabelOrder => ({
  id: "00000000-0000-4000-8000-000000000001",
  createdAt: new Date("2026-11-02T09:00:00Z"),
  recipient: "Amel B.",
  phone: "+21650000000",
  address: "Rue Ibn Khaldoun",
  landmark: "près de la pharmacie",
  city: { fr: "Tunis", en: "Tunis", ar: "تونس" },
  parcels: [parcel(1)],
  ...over,
});

describe("PRO-06: the label model", () => {
  it("PRO-06: recipient, masked phone, address, landmark, city and the parcel's barcode; no amount", () => {
    const m = labelsModel([order()], "fr");
    expect(m.labels).toEqual([
      {
        name: "Amel B.",
        phone: "+216 50 ••• 000",
        address: "Rue Ibn Khaldoun",
        landmark: "près de la pharmacie",
        city: "Tunis",
        barcode: "FG-TEST-0001-1",
        count: null,
      },
    ]);
    expect(JSON.stringify(m)).not.toContain("50000000");
    expect(m.recipient).toBe(messages.fr.apiPdf.label.recipient);
  });

  it("PRO-06: n / total counts the parcels not canceled, and only the ones to collect are printed", () => {
    const parcels = [parcel(1, "canceled"), parcel(2, "taken"), parcel(3), parcel(4)];
    const m = labelsModel([order({ parcels })], "fr");
    expect(m.labels.map((l) => [l.barcode, l.count])).toEqual([
      ["FG-TEST-0001-3", "Colis 2 / 3"],
      ["FG-TEST-0001-4", "Colis 3 / 3"],
    ]);
  });

  it("PRO-06: a parcel without a barcode is left out, a missing field prints nothing", () => {
    const m = labelsModel(
      [
        order({ parcels: [parcel(1, "to_collect", null)] }),
        order({ recipient: null, phone: null, address: null, landmark: "", city: null }),
      ],
      "ar",
    );
    expect(m.labels).toEqual([
      expect.objectContaining({
        name: null,
        phone: null,
        address: null,
        landmark: null,
        city: null,
      }),
    ]);
  });

  it("PRO-06: orders in the order given, the city in the label's language, the file dated by the newest order", () => {
    const newer = order({
      createdAt: new Date("2026-11-03T09:00:00Z"),
      parcels: [parcel(9)],
    });
    const m = labelsModel([newer, order()], "ar");
    expect(m.labels.map((l) => [l.barcode, l.city])).toEqual([
      ["FG-TEST-0001-9", "تونس"],
      ["FG-TEST-0001-1", "تونس"],
    ]);
    expect(m.documentDate).toEqual(newer.createdAt);
  });

  it("PRO-06 BO-08: the states asked for are printed, one parcel alone keeps its place in the order", () => {
    const parcels = [parcel(1, "canceled"), parcel(2, "at_depot"), parcel(3), parcel(4, "lost")];
    const staff = labelsModel([order({ parcels })], "fr", {
      printable: (s) => s !== "lost" && s !== "canceled",
    });
    expect(staff.labels.map((l) => [l.barcode, l.count])).toEqual([
      ["FG-TEST-0001-2", "Colis 1 / 3"],
      ["FG-TEST-0001-3", "Colis 2 / 3"],
    ]);
    const one = labelsModel([order({ parcels })], "fr", { parcelId: parcels[2]!.id });
    expect(one.labels.map((l) => [l.barcode, l.count])).toEqual([
      ["FG-TEST-0001-3", "Colis 2 / 3"],
    ]);
  });
});
