import { describe, expect, it } from "vitest";
import {
  canApproveGrid,
  canPrepareGrid,
  canReadGrids,
  compareGrids,
  formFromGrid,
  gridListQuery,
  gridState,
  gridsSearch,
  parseGridForm,
  parseGridsFilters,
  priceListRefusalOf,
  removedServices,
  startsAtApproval,
  type PriceList,
} from "./price-grids";

const none = new Map<string, "draft" | "ended">();
const grid = (over: Partial<PriceList> = {}): PriceList => ({
  id: "g1",
  contract_id: null,
  company_id: null,
  company_name: null,
  version: 1,
  status: "approved",
  in_force: true,
  effective_on: "2026-12-01",
  valid_from: "2026-11-30T23:00:00Z",
  prices: [
    { service: "express", zone_id: null, base_millimes: 6000, packaging_millimes: null },
    { service: "standard", zone_id: null, base_millimes: 4000, packaging_millimes: 500 },
  ],
  fees: {
    distance_millimes: null,
    weight_included_g: 5000,
    weight_per_kg_millimes: 300,
    fragile_millimes: null,
  },
  created_by: null,
  created_by_name: null,
  created_at: "2026-11-01T08:00:00Z",
  approved_by: null,
  approved_by_name: null,
  approved_at: "2026-11-30T23:00:00Z",
  ...over,
});
const error = (code: string, reason?: string) => ({
  error: { code, fields: reason ? [{ name: "x", reason }] : [] },
});

describe("DR14 DR15 DR17 rights on the grids", () => {
  it("follows the matrix", () => {
    expect(canReadGrids("accountant")).toBe(true);
    expect(canReadGrids("agent")).toBe(false);
    expect(canPrepareGrid("operations")).toBe(true);
    expect(canPrepareGrid("management")).toBe(false);
    expect(canApproveGrid("management")).toBe(true);
    expect(canApproveGrid("admin")).toBe(false);
  });
});

describe("GES-01 the state of a grid", () => {
  const now = new Date("2026-12-22T10:00:00Z");
  it("is pending, in force, upcoming or replaced", () => {
    expect(gridState(grid({ status: "draft", in_force: false, valid_from: null }), now, none)).toBe(
      "pending",
    );
    expect(gridState(grid(), now, none)).toBe("inForce");
    expect(
      gridState(grid({ in_force: false, valid_from: "2027-01-01T00:00:00Z" }), now, none),
    ).toBe("upcoming");
    expect(gridState(grid({ in_force: false }), now, none)).toBe("past");
  });
  it("R206 an approved grid of a contract still to approve waits for it, it is not past", () => {
    const own = grid({ contract_id: "c1", in_force: false });
    const waits = new Map([["c1", "draft"]] as const);
    expect(gridState(own, now, waits)).toBe("waitingContract");
    expect(gridState(own, now, none)).toBe("past");
    expect(gridState({ ...own, status: "draft" }, now, waits)).toBe("pending");
  });
  it("R206 a future grid of an ended contract will never price: it is past, not upcoming", () => {
    const own = grid({ contract_id: "c1", in_force: false, valid_from: "2027-01-01T00:00:00Z" });
    expect(gridState(own, now, none)).toBe("upcoming");
    expect(gridState(own, now, new Map([["c1", "ended"]] as const))).toBe("past");
  });
  it("CC4 T52 starts at the approval once the start day has begun", () => {
    expect(startsAtApproval("2026-12-21", "2026-12-22")).toBe(true);
    expect(startsAtApproval("2026-12-22", "2026-12-22")).toBe(true);
    expect(startsAtApproval("2026-12-23", "2026-12-22")).toBe(false);
  });
});

describe("GES-01 the grids address", () => {
  it("reads scope and view, and builds the query", () => {
    const f = parseGridsFilters(new URLSearchParams("portee=contrat&etat=a-valider"));
    expect(f).toEqual({ scope: "contract", view: "draft" });
    expect(gridListQuery(f)).toEqual({ scope: "contract", status: ["draft"] });
    expect(gridsSearch(f)).toBe("onglet=grilles&portee=contrat&etat=a-valider");
    const d = parseGridsFilters(new URLSearchParams("etat=nope"));
    expect(gridListQuery(d)).toEqual({ scope: "general" });
    expect(gridsSearch(d)).toBe("onglet=grilles");
  });
});

describe("R206 T52 a new grid against the one in force", () => {
  it("lists changed prices, new lines and removed lines", () => {
    const next = grid({
      prices: [
        { service: "express", zone_id: null, base_millimes: 7000, packaging_millimes: null },
        { service: "express", zone_id: "z1", base_millimes: 8000, packaging_millimes: null },
      ],
      fees: { ...grid().fees, weight_per_kg_millimes: 400 },
    });
    const diff = compareGrids(next, grid());
    expect(diff.lines[0]).toEqual({ isNew: false, base: 6000 });
    expect(diff.lines[1]).toEqual({ isNew: true });
    expect(diff.removed).toEqual([{ service: "standard", zone_id: null }]);
    expect(diff.fees).toEqual({ weight_per_kg_millimes: 300 });
  });
  it("shows a packaging that changed, to or from none", () => {
    const next = grid({
      prices: [{ service: "express", zone_id: null, base_millimes: 6000, packaging_millimes: 100 }],
    });
    expect(compareGrids(next, grid()).lines[0]).toEqual({ isNew: false, packaging: null });
  });
  it("names the services that leave the offer", () => {
    expect(removedServices([{ service: "express" }], grid().prices)).toEqual(["standard"]);
  });
});

describe("GES-01 DR15 the new grid form", () => {
  const today = "2026-12-22";
  it("is prefilled from a grid", () => {
    const form = formFromGrid(grid(), "fr");
    expect(form.effectiveOn).toBe("");
    expect(form.lines[1]).toMatchObject({
      service: "standard",
      zoneId: "",
      base: "4,000",
      packaging: "0,500",
    });
    expect(form.fees).toEqual({ distance: "", weightKg: "5", perKg: "0,300", fragile: "" });
    expect(formFromGrid(null, "fr").lines).toHaveLength(1);
  });
  it("builds the exact body, with integer millimes and grams", () => {
    const form = { ...formFromGrid(grid(), "fr"), effectiveOn: today };
    expect(parseGridForm(form, null, "fr", today)).toEqual({
      ok: true,
      body: { effective_on: today, prices: grid().prices, fees: grid().fees },
    });
    const none = { ...form, fees: { distance: "", weightKg: "", perKg: "", fragile: "" } };
    const parsed = parseGridForm(none, "c1", "fr", today);
    expect(parsed).toEqual({
      ok: true,
      body: { contract_id: "c1", effective_on: today, prices: grid().prices },
    });
  });
  it("refuses a missing or past date, duplicates, bad amounts, bad weight and no line", () => {
    const base = formFromGrid(grid(), "fr");
    const form = {
      effectiveOn: "2026-12-21",
      lines: [
        { ...base.lines[0]!, base: "abc" },
        { ...base.lines[0]!, base: "", packaging: "1,2345" },
      ],
      fees: { distance: "x", weightKg: "1000", perKg: "", fragile: "" },
    };
    const parsed = parseGridForm(form, null, "fr", today);
    expect(parsed).toEqual({
      ok: false,
      errors: {
        effectiveOn: "past",
        lines: [
          { base: "amount" },
          { service: "duplicate", base: "required", packaging: "amount" },
        ],
        fees: { distance: "amount", weightKg: "weight" },
      },
    });
    const empty = parseGridForm({ ...base, lines: [] }, null, "fr", today);
    expect(empty).toMatchObject({ ok: false, errors: { effectiveOn: "required", noLines: true } });
  });
});

describe("CC4 the refusals of a grid", () => {
  it("keeps SAME_ACTOR apart from forbidden", () => {
    expect(priceListRefusalOf(403, error("SAME_ACTOR", "preparedBySelf"))).toBe("sameActor");
    expect(priceListRefusalOf(403, error("ACCESS_DENIED"))).toBe("forbidden");
    expect(priceListRefusalOf(409, error("STATE_CONFLICT", "notDraft"))).toBe("notDraft");
    expect(priceListRefusalOf(409, error("KEY_REUSED"))).toBe("keyReused");
    expect(priceListRefusalOf(422, error("RULE_REFUSED", "unknownZone"))).toBe("unknownZone");
    expect(priceListRefusalOf(422, error("RULE_REFUSED", "pastDate"))).toBe("pastDate");
    expect(priceListRefusalOf(500, {})).toBeNull();
  });
});
