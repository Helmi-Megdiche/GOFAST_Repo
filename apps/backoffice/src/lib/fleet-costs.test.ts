import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import { createDocumentKeys } from "./documents";
import { createEquipment, equipmentBody, equipmentForm } from "./equipment";
import {
  EMPTY_EXPENSE,
  createExpense,
  expenseBody,
  expenseForm,
  fetchExpenses,
  type FleetExpense,
} from "./expenses";
import { equipmentSearch, expenseQuery, expenseSearch, fleetTabs } from "./fleet-view";
import { parseEquipmentFilters, parseExpenseFilters, parseTab } from "./fleet-view";
import {
  changedFields,
  formatKm,
  litresText,
  parseKm,
  parseLitres,
  refusalOf,
} from "./fleet-write";
import { EMPTY_MAINTENANCE, maintenanceBody } from "./maintenance";
import { mileageBody } from "./mileage";
import { canOpen } from "./nav";

// GES-07 (A27, DR19, DR31): the tabs, the address, what is typed, the bodies and the refusals. Today is fixed.

const TODAY = "2026-12-24";
const V = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c03";
const D = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d05";
const q = (s: string) => new URLSearchParams(s);

describe("tabs and roles", () => {
  it("GES-07 DR19: four tabs for the fleet readers, only the expenses for the accountant, none for the others", () => {
    for (const role of ["management", "operations", "logistics", "admin"] as const)
      expect(fleetTabs(role)).toEqual(["vehicules", "entretiens", "materiel", "depenses"]);
    expect(fleetTabs("accountant")).toEqual(["depenses"]);
    for (const role of ["agent", "cashier", "customer_service"] as const)
      expect(fleetTabs(role)).toEqual([]);
  });

  it("GES-07 DR31: the accountant opens the fleet page, the cashier does not", () => {
    expect(canOpen("accountant", "flotte")).toBe(true);
    expect(canOpen("cashier", "flotte")).toBe(false);
    expect(canOpen("hr", "flotte")).toBe(false);
  });

  it("GES-07: `vue` picks the tab, vehicles by default, and never a tab the role may not read", () => {
    expect(parseTab(q(""), "logistics")).toBe("vehicules");
    expect(parseTab(q("vue=materiel"), "logistics")).toBe("materiel");
    expect(parseTab(q("vue=nope"), "logistics")).toBe("vehicules");
    expect(parseTab(q("vue=entretiens"), "accountant")).toBe("depenses");
  });

  it("GES-07: the expense filters live in the address; a bad value and the accountant's vehicle are dropped", () => {
    const address = `vue=depenses&du=2026-12-01&au=2026-12-31&vehicule=${V}&categorie=fuel&justificatif=manquant`;
    const filters = parseExpenseFilters(q(address), "logistics");
    expect(filters).toEqual({
      from: "2026-12-01",
      to: "2026-12-31",
      vehicle: V,
      category: "fuel",
      missing: true,
    });
    expect(expenseSearch(filters)).toBe(address);
    expect(expenseQuery(filters)).toEqual({
      from: "2026-12-01",
      to: "2026-12-31",
      vehicle_id: V,
      category: "fuel",
      receipt: "missing",
    });
    expect(parseExpenseFilters(q(address), "accountant").vehicle).toBe("");
    expect(parseExpenseFilters(q("du=2026-02-30&categorie=beer&vehicule=1"), "admin")).toEqual({
      from: "",
      to: "",
      vehicle: "",
      category: "",
      missing: false,
    });
  });

  it("GES-07: the equipment filters live in the address", () => {
    const address = `vue=materiel&etat=toRepair&livreur=${D}&q=casque`;
    expect(equipmentSearch(parseEquipmentFilters(q(address)))).toBe(address);
  });
});

describe("what is typed", () => {
  it.each([
    ["40,50", 40_500],
    ["40.5", 40_500],
    ["40", 40_000],
    ["0,01", 10],
    ["٤٠٫٥٠", 40_500],
    // 1,005 L has three decimals: refused, never rounded; 0 and too much too.
    ["1,005", null],
    ["0", null],
    ["10000,01", null],
    ["-1", null],
    ["abc", null],
  ])("GES-07: %s litres are %s millilitres, by string arithmetic", (text, ml) => {
    expect(parseLitres(text)).toBe(ml);
  });

  it("GES-07: millilitres are shown in litres with 2 decimals, in the reader's separator", () => {
    expect(litresText(40_500, "fr")).toBe("40,50");
    expect(litresText(10, "en")).toBe("0.01");
  });

  it.each([
    ["18240", "fr", 18_240],
    ["18 240", "fr", 18_240],
    ["18,240", "en", 18_240],
    ["0", "fr", 0],
    ["2000000", "ar", 2_000_000],
    ["2000001", "fr", null],
    ["18,240", "fr", null],
    ["12.5", "en", null],
  ] as const)("GES-07: %s km (%s) is %s", (text, locale, km) => {
    expect(parseKm(text, locale)).toBe(km);
  });

  it("GES-07: km are grouped as amounts are", () => {
    expect(formatKm(18_240, "fr")).toBe("18\u00a0240");
    expect(formatKm(18_240, "ar")).toBe("18,240");
  });
});

describe("mileage body", () => {
  const form = { read_on: TODAY, km: "0", previous_km: "18 240", reason: " Panne " };

  it("GES-07: a ticked box sends the old km and the reason, an unticked one neither", () => {
    expect(mileageBody({ ...form, replaced: true }, "fr", TODAY)).toEqual({
      body: { read_on: TODAY, km: 0, replacement: { previous_km: 18_240, reason: "Panne" } },
    });
    expect(mileageBody({ ...form, replaced: false }, "fr", TODAY)).toEqual({
      body: { read_on: TODAY, km: 0 },
    });
  });

  it("GES-07: a replacement needs the old km and a reason", () => {
    expect(
      mileageBody({ ...form, replaced: true, previous_km: "x", reason: "  " }, "fr", TODAY),
    ).toEqual({
      errors: {
        "replacement.previous_km": "kmInvalid",
        "replacement.reason": "reasonRequired",
      },
    });
  });
});

describe("maintenance body", () => {
  const form = { ...EMPTY_MAINTENANCE, vehicle_id: V, work: " Vidange " };

  it("GES-07: planned needs a date or a km; done km needs the day; no day in the future", () => {
    expect(maintenanceBody(form, "fr", TODAY)).toEqual({ errors: { due_on: "dueRequired" } });
    expect(maintenanceBody({ ...form, done_km: "100" }, "fr", TODAY)).toEqual({
      errors: { done_km: "doneDayRequired", due_on: "dueRequired" },
    });
    expect(maintenanceBody({ ...form, done_on: "2026-12-25" }, "fr", TODAY)).toEqual({
      errors: { done_on: "futureDate" },
    });
    expect(maintenanceBody({ ...EMPTY_MAINTENANCE, due_km: "x" }, "fr", TODAY)).toEqual({
      errors: { vehicle_id: "vehicleRequired", work: "workRequired", due_km: "kmInvalid" },
    });
    expect(maintenanceBody({ ...form, due_km: "20 000" }, "fr", TODAY)).toEqual({
      body: {
        vehicle_id: V,
        work: "Vidange",
        due_on: null,
        due_km: 20_000,
        done_on: null,
        done_km: null,
        note: null,
      },
    });
  });
});

describe("equipment body", () => {
  const form = { ...equipmentForm(null), name: "Casque", holder: "driver" as const, driver_id: D };

  it("GES-07: one holder only; a lost or retired item sends none", () => {
    expect(equipmentBody({ ...form, vehicle_id: V })).toMatchObject({
      body: { driver_id: D, vehicle_id: null },
    });
    for (const condition of ["lost", "retired"] as const)
      expect(equipmentBody({ ...form, condition })).toMatchObject({
        body: { condition, driver_id: null, vehicle_id: null },
      });
    expect(equipmentBody({ ...form, driver_id: "" })).toEqual({
      errors: { driver_id: "driverRequired" },
    });
  });

  it("GES-07: a change sends only what differs", () => {
    const before = equipmentBody(form);
    const after = equipmentBody({ ...form, holder: "vehicle", vehicle_id: V });
    if ("errors" in before || "errors" in after) throw new Error("bodies expected");
    expect(changedFields(before.body, after.body)).toEqual({ driver_id: null, vehicle_id: V });
    expect(changedFields(before.body, before.body)).toBeNull();
  });
});

describe("expense body", () => {
  const form = {
    ...EMPTY_EXPENSE,
    category: "fuel" as const,
    spent_on: TODAY,
    amount_millimes: "85,500",
    vehicle_id: V,
    payment_method: "cash" as const,
    fuel_ml: "40,50",
    mileage_km: "18240",
  };

  it("GES-07: integer millimes and millilitres", () => {
    expect(expenseBody(form, "fr", TODAY)).toEqual({
      body: {
        category: "fuel",
        amount_millimes: 85_500,
        spent_on: TODAY,
        vehicle_id: V,
        payment_method: "cash",
        fuel_ml: 40_500,
        mileage_km: 18_240,
        supplier: null,
        note: null,
      },
    });
  });

  it("GES-07: litres only for fuel, km only with a vehicle, a vehicle for fuel, no future day", () => {
    expect(expenseBody({ ...form, category: "other", vehicle_id: "" }, "fr", TODAY)).toMatchObject({
      body: { fuel_ml: null, mileage_km: null, vehicle_id: null },
    });
    expect(expenseBody({ ...form, vehicle_id: "" }, "fr", TODAY)).toEqual({
      errors: { vehicle_id: "vehicleRequired" },
    });
    expect(
      expenseBody(
        { ...form, spent_on: "2026-12-25", amount_millimes: "0", payment_method: "" },
        "fr",
        TODAY,
      ),
    ).toEqual({
      errors: {
        spent_on: "futureDate",
        amount_millimes: "amountInvalid",
        payment_method: "methodRequired",
      },
    });
    expect(expenseBody({ ...form, amount_millimes: "100000000,001" }, "fr", TODAY)).toEqual({
      errors: { amount_millimes: "amountInvalid" },
    });
  });

  it("GES-07: the form of an expense reads back to the same body", () => {
    const made = expenseBody(form, "fr", TODAY);
    if ("errors" in made) throw new Error("body expected");
    const saved = {
      ...made.body,
      vehicle: { id: V, name: "Moto Sym", plate: "118 TU 9921" },
    } as unknown as FleetExpense;
    expect(expenseBody(expenseForm(saved, "fr"), "fr", TODAY)).toEqual(made);
  });
});

const error = (fields: { name: string; reason: string }[], code = "RULE_REFUSED") => ({
  error: { code, fields },
});

describe("refusals", () => {
  it.each([
    [422, "km", "mileageBelowEarlier"],
    [422, "done_km", "mileageAboveLater"],
    [422, "mileage_km", "mileageBelowEarlier"],
    [422, "replacement.previous_km", "mileageBelowEarlier"],
    [422, "read_on", "replacementSameDay"],
    [422, "read_on", "futureDate"],
    [422, "spent_on", "monthClosed"],
    [422, "reference", "referenceTaken"],
    [422, "driver_id", "driverNotFound"],
    [409, "vehicle_id", "outOfService"],
    [409, "driver_id", "notUsable"],
    [422, "vehicle_id", "vehicleNotFound"],
  ])("GES-07: %i %s %s is said under its field", (status, name, reason) => {
    expect(refusalOf(status, error([{ name, reason }]), [name])).toEqual({
      status: "refused",
      errors: { [name]: reason },
      form: null,
    });
  });

  it("GES-07: a 400 has our own words per field", () => {
    const fields = [
      { name: "due_on", reason: "required" },
      { name: "done_km", reason: "invalid" },
      { name: "amount_millimes", reason: "invalid" },
      { name: "vehicle_id", reason: "required" },
    ];
    expect(
      refusalOf(400, error(fields), ["due_on", "done_km", "amount_millimes", "vehicle_id"]),
    ).toEqual({
      status: "refused",
      errors: {
        due_on: "dueRequired",
        done_km: "doneDayRequired",
        amount_millimes: "amountInvalid",
        vehicle_id: "vehicleRequired",
      },
      form: null,
    });
  });

  it("GES-07: a closed month on a removal is said for the whole dialog; busy, cut and unknown", () => {
    expect(refusalOf(409, error([{ name: "id", reason: "monthClosed" }]), [])).toEqual({
      status: "refused",
      errors: {},
      form: "monthClosed",
    });
    expect(refusalOf(409, error([{ name: "request", reason: "busy" }]), [])).toEqual({
      status: "busy",
    });
    expect(refusalOf(504, undefined, [])).toEqual({ status: "unsure" });
    expect(refusalOf(503, undefined, [])).toEqual({ status: "unavailable" });
    expect(refusalOf(404, undefined, [])).toEqual({ status: "notFound" });
    expect(refusalOf(422, error([{ name: "x", reason: "y" }]), [])).toMatchObject({
      form: "form",
    });
  });
});

describe("the calls", () => {
  it("GES-07: a POST carries its key and a lost answer is unsure", async () => {
    const keys: (string | null)[] = [];
    let cut = true;
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async (request) => {
        keys.push(request.headers.get("idempotency-key"));
        if (cut) throw new Error("cut");
        return new Response("{}", { status: 201, headers: { "content-type": "application/json" } });
      },
    });
    const made = expenseBody(
      {
        ...EMPTY_EXPENSE,
        category: "other",
        spent_on: TODAY,
        amount_millimes: "1",
        payment_method: "cash",
      },
      "fr",
      TODAY,
    );
    if ("errors" in made) throw new Error("body expected");
    expect(await createExpense(client, made.body, "key-1")).toEqual({ status: "unsure" });
    cut = false;
    expect((await createExpense(client, made.body, "key-1")).status).toBe("ok");
    expect((await createEquipment(client, { name: "Casque" }, "key-2")).status).toBe("ok");
    expect(keys).toEqual(["key-1", "key-1", "key-2"]);
  });

  it("GES-07: the list keeps the total and the count of all the matches", async () => {
    const client = createApiClient({
      baseUrl: "http://api.test",
      fetch: async () =>
        Response.json({ items: [], next_cursor: null, total_millimes: 5000, count: 3 }),
    });
    expect(await fetchExpenses(client, {})).toEqual({
      status: "ok",
      items: [],
      nextCursor: null,
      totalMillimes: 5000,
      count: 3,
    });
  });
});

// R202 GH-438: the expense dialog keeps its key unless the answer is `refused`; a lost answer must not read as that.
describe("R202 GH-438: a lost answer on a new expense", () => {
  it("is unsure, not refused, so the second Save sends the same key", async () => {
    const keys: (string | null)[] = [];
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async (request) => {
        keys.push(request.headers.get("Idempotency-Key"));
        return new Response(
          JSON.stringify({
            error: { code: "STATE_CONFLICT", fields: [{ name: "request", reason: "answerLost" }] },
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        );
      },
    });
    const attempts = createDocumentKeys();
    for (let save = 0; save < 2; save += 1) {
      const answer = await createExpense(client, {} as never, attempts.forAttempt("same body"));
      expect(answer.status).toBe("unsure");
      // components/fleet/expense-dialog.tsx
      if (answer.status === "refused") attempts.done("same body");
    }
    expect(keys[1]).toBe(keys[0]);
  });
});
