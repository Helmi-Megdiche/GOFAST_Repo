import { describe, expect, it } from "vitest";
import { asks, type Candidate, mainPart, pickedText, rank, type SearchZone } from "./query.ts";

const box = { minLng: 10, minLat: 36, maxLng: 10.1, maxLat: 36.1 };
const ZONES: SearchZone[] = [
  { id: "marsa", names: ["La Marsa", "المرسى", "La Marsa"], box },
  { id: "carthage", names: ["Carthage", "قرطاج", "Carthage"], box },
];
const c = (name: string, zoneId: string | null = null, area = ""): Candidate => ({
  name,
  zoneId,
  area,
});

describe("CMD-02: the street in a typed address", () => {
  it.each([
    ["12 rue de Marseille", "rue de Marseille"],
    ["25, av. Habib Bourguiba, imm. Carthage, 3e étage", "avenue Habib Bourguiba"],
    ["rue Ibn Khaldoun en face de la poste", "rue Ibn Khaldoun"],
    ["rue Ibn Khaldoun 3e étage", "rue Ibn Khaldoun"],
    ["شارع الحبيب بورقيبة 32", "شارع الحبيب بورقيبة"],
    ["نهج مرسيليا عمارة 4 طابق 2", "نهج مرسيليا"],
    ["rue du 18 janvier 1952", "rue du 18 janvier 1952"],
    ["12 rue 8603", "rue 8603"],
  ])("CMD-02: %s", (typed, main) => {
    expect(mainPart(typed)).toBe(main);
  });
});

describe("CMD-02: what is asked", () => {
  it("asks a street alone as typed, and in the served area so that it comes before a far town", () => {
    expect(asks("rue de Marseille", ZONES)).toEqual([
      { q: "rue de Marseille" },
      { q: "rue de Marseille", box },
    ]);
    expect(asks("rue de Marseille", [])).toEqual([{ q: "rue de Marseille" }]);
  });

  it.each(["???", "(((", "12 / 3"])("asks nothing for %s", (typed) => {
    expect(asks(typed, ZONES)).toEqual([]);
  });

  it("asks the street in the box of a named délégation, then anywhere", () => {
    expect(asks("12 rue des Roses, La Marsa", ZONES)).toEqual([
      { q: "12 rue des Roses, La Marsa" },
      { q: "rue des Roses", box },
      { q: "rue des Roses" },
    ]);
  });
});

describe("CMD-02: the order of the places", () => {
  it("puts the words of the street first, then the named délégation, then the server's order", () => {
    const lists = [
      [c("Rue des Lilas", "marsa"), c("Rue des Roses", "carthage"), c("Rue des Roses", "marsa")],
    ];
    expect(rank("rue des Roses La Marsa", ZONES, lists).map((x) => [x.name, x.zoneId])).toEqual([
      ["Rue des Roses", "marsa"],
      ["Rue des Roses", "carthage"],
      ["Rue des Lilas", "marsa"],
    ]);
  });
});

describe("CMD-02: what the field becomes", () => {
  it.each([
    ["rue de mars", "Rue de Marseille", "Rue de Marseille"],
    ["12 rue de mars", "Rue de Marseille", "12 Rue de Marseille"],
    ["12 bis rue de mars", "Rue de Marseille", "12 bis Rue de Marseille"],
    ["12 rue de Marseille, 3e étage", "Rue de Marseille", "12 Rue de Marseille, 3e étage"],
    ["12 rue du lac, imm B, 3e étage", "Rue du Lac Toba", "12 Rue du Lac Toba, imm B, 3e étage"],
    ["av bourg", "Avenue Habib Bourguiba", "Avenue Habib Bourguiba"],
    ["7 bd. du 9 avr, bloc C", "Boulevard du 9 Avril", "7 Boulevard du 9 Avril, bloc C"],
    ["12 rue de marse, tunis", "Rue de Marseille", "12 Rue de Marseille, tunis"],
    ["rue X (face à la poste)", "Rue Y", "Rue Y (face à la poste)"],
    ["شارع باريس 40", "شارع باريس", "شارع باريس 40"],
    ["menzah 6", "El Menzah 6", "El Menzah 6"],
    ["12 bourguiba", "Avenue Habib Bourguiba", "12 Avenue Habib Bourguiba"],
    ["12bis bourguiba", "Avenue Habib Bourguiba", "12bis Avenue Habib Bourguiba"],
    ["5 bis bourguiba", "Avenue Habib Bourguiba", "5 bis Avenue Habib Bourguiba"],
    ["١٢ بورقيبة", "شارع بورقيبة", "١٢ شارع بورقيبة"],
    ["12, bourguiba", "Avenue Habib Bourguiba", "12, Avenue Habib Bourguiba"],
    ["12bis, bourguiba", "Avenue Habib Bourguiba", "12bis, Avenue Habib Bourguiba"],
    ["12b bourguiba", "Avenue Habib Bourguiba", "12b Avenue Habib Bourguiba"],
    ["12-14 bourguiba", "Avenue Habib Bourguiba", "12-14 Avenue Habib Bourguiba"],
    ["14 janvier", "Avenue du 14 Janvier", "Avenue du 14 Janvier"],
    ["Appt 4, El Menzah 6", "El Menzah 6", "Appt 4, El Menzah 6"],
  ])("CMD-02: %s", (typed, name, text) => {
    expect(pickedText(typed, name)).toBe(text);
  });

  it.each([
    ["12 rue de mars, La Marsa, 3e étage", "12 Rue de Marseille, 3e étage"],
    ["La Marsa, 12 rue de mars", "12 Rue de Marseille"],
    ["12 rue de mars - La Marsa", "12 Rue de Marseille"],
    ["12 rue de mars, la marsa (portail bleu)", "12 Rue de Marseille, (portail bleu)"],
    ["12 rue de mars (La Marsa)", "12 Rue de Marseille"],
    ["12 rue de mars / La Marsa", "12 Rue de Marseille"],
    ["12 rue de mars; La Marsa", "12 Rue de Marseille"],
    ["12 rue de mars, à La Marsa", "12 Rue de Marseille"],
    ["12 rue de mars, 2070 La Marsa", "12 Rue de Marseille"],
    ["12 rue de mars, المرسي", "12 Rue de Marseille"],
    ["Bloc A, La Marsa, 12 rue de mars", "Bloc A, 12 Rue de Marseille"],
    ["12 rue de mars, La Marsa, à 2 m - portail", "12 Rue de Marseille, à 2 m - portail"],
  ])("drops a typed délégation the place is not in: %s", (typed, text) => {
    expect(pickedText(typed, "Rue de Marseille", ["La Marsa", "المرسى"])).toBe(text);
  });

  it.each([
    [
      "12 rue de mars, résidence Carthage, 3e étage",
      "12 Rue de Marseille, résidence Carthage, 3e étage",
    ],
    ["12 rue de mars, en face de Carthage Land", "12 Rue de Marseille, en face de Carthage Land"],
    ["Résidence Carthage, 12 rue de mars", "Résidence Carthage, 12 Rue de Marseille"],
    ["12 rue de mars, carthage", "12 Rue de Marseille"],
  ])("keeps a building named after a délégation: %s", (typed, text) => {
    expect(pickedText(typed, "Rue de Marseille", ["Carthage", "قرطاج"])).toBe(text);
  });

  it.each([
    ["12 rue de mars, medina", ["Médina"]],
    ["12 rue de mars, اريانة المدينة", ["أريانة المدينة"]],
  ])("compares a délégation without accents: %s", (typed, names) => {
    expect(pickedText(typed, "Rue de Marseille", names)).toBe("12 Rue de Marseille");
  });
});
