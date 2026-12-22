import { describe, expect, it } from "vitest";
import { render } from "./render.ts";
import type { Label, LabelsModel } from "./model.ts";

// PRO-06: the model becomes a PDF. The layout itself is looked at on rendered samples.
const label: Label = {
  name: "Amel B.",
  phone: "+216 50 ••• 000",
  address: "Rue Ibn Khaldoun",
  landmark: "près de la pharmacie",
  city: "Tunis",
  barcode: "FG-7K4M-2QXP-1",
  count: null,
};
const model = (labels: Label[], lang: LabelsModel["lang"] = "fr"): LabelsModel => ({
  lang,
  title: "Étiquettes",
  recipient: "Destinataire",
  documentDate: new Date("2026-11-02T09:00:00Z"),
  labels,
});
const pages = (pdf: Buffer) => pdf.toString("latin1").match(/\/Type \/Page\b/g)?.length;

describe("PRO-06: render", () => {
  it("PRO-06: one A6 page per label, embedded fonts, no Helvetica", async () => {
    for (const lang of ["fr", "ar"] as const) {
      const pdf = await render(model([label, label, label], lang));
      const source = pdf.toString("latin1");
      expect(pages(pdf)).toBe(3);
      expect(source).toContain("/MediaBox [0 0 297.64 419.53]");
      expect(source).not.toContain("Helvetica");
    }
  });

  it("PRO-06: the logo is embedded once for the whole file", async () => {
    const images = (pdf: Buffer) => pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length;
    expect(images(await render(model(Array.from({ length: 5 }, () => label))))).toBe(1);
  });

  it("PRO-06: the same data gives the same bytes", async () => {
    expect((await render(model([label]))).equals(await render(model([label])))).toBe(true);
  });

  it("PRO-06: very long fields do not add a page", async () => {
    const long = "نهج طويل جدا ".repeat(100);
    const pdf = await render(
      model(
        [{ ...label, name: "A".repeat(500), address: long, landmark: long, city: long }],
        "ar",
      ),
    );
    expect(pages(pdf)).toBe(1);
  });

  it("PRO-06: a label with no field but the barcode still renders", async () => {
    const bare = { ...label, name: null, phone: null, address: null, landmark: null, city: null };
    expect(pages(await render(model([bare])))).toBe(1);
  });
});
