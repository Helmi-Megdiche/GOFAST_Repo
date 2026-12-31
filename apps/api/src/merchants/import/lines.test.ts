import { describe, expect, it } from "vitest";
import { columnsOf, readLine, thousandths, zoneIndex } from "./lines.ts";

// MER5 (PRO-02, T08): the header and the cells of one line of an import file.

const zones = zoneIndex([
  { id: "z1", name: "La Médina", name_ar: "المدينة", name_en: "Medina" },
  { id: "z2", name: "Raoued", name_ar: "رواد", name_en: "Raoued" },
]);
const HEADER = ["Nom", "Téléphone", "ADRESSE", "ville", "contenu", "Poids-KG", "cod tnd", "Repère"];
const columns = columnsOf(HEADER);
const good = ["Ali Test", "20 123 456", "1 Rue Test", " la medina ", "Livres", "1,5", "12.345", ""];
const line = (over: Record<number, string>) =>
  readLine(
    good.map((c, i) => over[i] ?? c),
    columns,
    zones,
  );

describe("T08 the header of an import file", () => {
  it("takes French or English names, whatever the case, accents, spaces and dashes; ignores other columns", () => {
    expect(
      columnsOf(["name", "phone", "address", "city", "content", "weight_kg", "x"]),
    ).toMatchObject({ name: 0, weight_kg: 5 });
    expect(columns).toMatchObject({ phone: 1, weight_kg: 5, cod_tnd: 6, landmark: 7 });
  });
  it("names every required column that is missing", () => {
    expect(() => columnsOf(["nom", "adresse"])).toThrowError(
      expect.objectContaining({
        fields: ["phone", "city", "content", "weight_kg"].map((c) => ({
          name: `columns.${c}`,
          reason: "required",
        })),
      }),
    );
  });
});

describe("T08 a line", () => {
  it("is read into what an order takes, grams and millimes by the digits", () => {
    expect(line({}).value).toEqual({
      name: "Ali Test",
      phone: "+21620123456",
      address: "1 Rue Test",
      landmark: "",
      instructions: "",
      content: "Livres",
      zoneId: "z1",
      weightG: 1500,
      codMillimes: 12345,
    });
    expect(line({ 3: "رواد", 6: "0" }).value).toMatchObject({ zoneId: "z2", codMillimes: 0 });
  });
  it("explains every bad cell, column by column", () => {
    const r = line({ 0: "", 1: "123", 2: "x".repeat(301), 3: "Nulle Part", 5: "abc", 6: "1,2345" });
    expect(r.value).toBeNull();
    expect(r.errors).toEqual([
      { name: "name", reason: "required" },
      { name: "phone", reason: "invalid" },
      { name: "address", reason: "tooLong" },
      { name: "city", reason: "outOfZone" },
      { name: "weight_kg", reason: "notNumber" },
      { name: "cod_tnd", reason: "notNumber" },
    ]);
    expect(line({ 4: "a\u0000b", 5: "0" }).errors).toEqual([
      { name: "content", reason: "invalid" },
      { name: "weight_kg", reason: "invalid" },
    ]);
  });
  it("reads a decimal exactly, never through a float", () => {
    expect([thousandths("1.005"), thousandths("0,1"), thousandths("7")]).toEqual([1005, 100, 7000]);
    for (const bad of ["1.0005", "-1", "1e3", ".5", "1 000", "9".repeat(20)])
      expect(thousandths(bad), bad).toBeNull();
  });
});

describe("SEC8 the texts of a line", () => {
  it("SEC8: are read clean, Arabic and emoji as they were typed", () => {
    const read = line({
      0: `\u202eAli${"\u0301".repeat(20)}`,
      2: "\u2066 1 Rue Test \u2069",
      3: "\u200fla medina",
      4: "Livres\u200e",
      7: "قُرْبَ المَسْجِدِ ❤️",
    });
    expect(read.errors).toEqual([]);
    expect(read.value).toMatchObject({
      name: `Ali${"\u0301".repeat(8)}`,
      address: "1 Rue Test",
      zoneId: "z1",
      content: "Livres",
      landmark: "قُرْبَ المَسْجِدِ ❤️",
    });
  });
  it("SEC8: a required cell with nothing left is refused like an empty one", () => {
    expect(line({ 0: "\u202e\u200f" }).errors).toEqual([{ name: "name", reason: "required" }]);
  });
});
