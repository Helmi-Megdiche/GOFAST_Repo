import type { components } from "@fastgo/contract";
import type { Page } from "@playwright/test";
import { SAMI, errorReply } from "./drivers-fixtures";
import type { Call } from "./helpers";

// GES-07: a small stateful fake of the mileage, maintenance, equipment and expenses routes, typed on the contract. Fake names only.

type Schemas = components["schemas"];
type Maintenance = Schemas["Maintenance"];
type Equipment = Schemas["Equipment"];
type Expense = Schemas["FleetExpense"];
type Reading = Schemas["MileageReading"];
type Reply = { status: number; body?: unknown } | "abort";

/** The fixed clock of the GES-07 specs: 23 December 2026 in Tunis. */
export const NOW = "2026-12-23T10:00:00Z";

const id = (kind: string, n: number) =>
  `${kind}d7c1e-0a52-4c0e-9b6a-1c1a1f5b${String(n).padStart(4, "0")}`;
export const V_SAMI = SAMI.vehicle!.id;
export const V_MEHDI = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c03";
export const SAMI_REF = { id: V_SAMI, name: "Moto Sym", plate: "123 TU 4567" };
export const MEHDI_REF = { id: V_MEHDI, name: "Moto Sym", plate: "118 TU 9921" };

export const E_FUEL = id("e1aa", 1);
export const E_CLOSED = id("e1aa", 3);
export const M_BRAKES = id("a1aa", 1);
export const Q_HELMET = id("b1aa", 1);
export const DOC_RECEIPT = id("d0cc", 1);

const maintenance = (
  over: Partial<Maintenance> & Pick<Maintenance, "id" | "work">,
): Maintenance => ({
  vehicle: SAMI_REF,
  due_on: null,
  due_km: null,
  done_on: null,
  done_km: null,
  note: null,
  state: "planned",
  ...over,
});

const MAINTENANCE = (): Maintenance[] => [
  maintenance({
    id: M_BRAKES,
    work: "Freins avant",
    vehicle: MEHDI_REF,
    due_km: 22_500,
    state: "overdue",
    note: "Plaquettes usées",
  }),
  maintenance({ id: id("a1aa", 2), work: "Vidange", due_on: "2027-01-10", state: "soon" }),
  maintenance({ id: id("a1aa", 3), work: "Pneus", due_km: 25_000, due_on: "2027-06-01" }),
  maintenance({
    id: id("a1aa", 4),
    work: "Chaîne",
    done_on: "2026-11-30",
    done_km: 17_900,
    state: "done",
  }),
];

const EQUIPMENT = (): Equipment[] => [
  {
    id: Q_HELMET,
    name: "Casque",
    reference: "CAS-014",
    driver: { id: SAMI.driver_id, name: SAMI.name },
    vehicle: null,
    condition: "good",
    note: null,
  },
  {
    id: id("b1aa", 2),
    name: "Caisson isotherme",
    reference: "CAI-002",
    driver: null,
    vehicle: MEHDI_REF,
    condition: "toRepair",
    note: "Fermeture cassée",
  },
  {
    id: id("b1aa", 3),
    name: "Gilet réfléchissant",
    reference: null,
    driver: null,
    vehicle: null,
    condition: "lost",
    note: null,
  },
];

const expense = (over: Partial<Expense> & Pick<Expense, "id" | "amount_millimes">): Expense => ({
  category: "fuel",
  spent_on: "2026-12-20",
  vehicle: SAMI_REF,
  payment_method: "cash",
  fuel_ml: null,
  mileage_km: null,
  supplier: null,
  note: null,
  receipts: [],
  purchase: null,
  editable: true,
  entered_by: { id: "u1", name: "Nadia B." },
  entered_at: NOW,
  ...over,
});

const EXPENSES = (): Expense[] => [
  expense({
    id: E_FUEL,
    amount_millimes: 85_500,
    fuel_ml: 40_500,
    mileage_km: 18_240,
    supplier: "Station Agil",
    receipts: [{ id: DOC_RECEIPT, name: "ticket-agil.pdf", content_type: "application/pdf" }],
  }),
  expense({
    id: id("e1aa", 2),
    amount_millimes: 1_240_000,
    category: "maintenance",
    spent_on: "2026-12-14",
    vehicle: MEHDI_REF,
    payment_method: "transfer",
    supplier: "Garage Ben Salah",
  }),
  expense({
    id: E_CLOSED,
    amount_millimes: 460_000,
    category: "insurance",
    spent_on: "2026-10-03",
    payment_method: "check",
    editable: false,
  }),
];

const READINGS = (): Reading[] => [
  {
    id: id("c1aa", 1),
    source: "typed",
    km: 18_240,
    read_on: "2026-12-12",
    can_remove: true,
    replacement: null,
  },
  {
    id: E_FUEL,
    source: "expense",
    km: 17_900,
    read_on: "2026-11-30",
    can_remove: false,
    replacement: null,
  },
];

/** A reply given in turn instead of doing a write (the last one is not repeated). */
type Queue = Reply[];

export function costsFake() {
  const state = {
    maintenance: MAINTENANCE(),
    equipment: EQUIPMENT(),
    expenses: EXPENSES(),
    readings: READINGS(),
    /** Every write: method, path, body and Idempotency-Key. */
    writes: [] as { method: string; path: string; body: unknown; key?: string }[],
    /** The query of each list read, by path. */
    reads: [] as { path: string; query: URLSearchParams }[],
    answers: {
      maintenance: [] as Queue,
      equipment: [] as Queue,
      expenses: [] as Queue,
      mileage: [] as Queue,
    },
    /** What each Idempotency-Key was answered. */
    served: new Map<string, unknown>(),
  };
  let n = 100;
  const listOf = <T>(items: T[]) => ({ status: 200, body: { items, next_cursor: null } });
  const refOf = (vehicleId: unknown) =>
    vehicleId === null || vehicleId === undefined
      ? null
      : vehicleId === V_MEHDI
        ? MEHDI_REF
        : vehicleId === V_SAMI
          ? SAMI_REF
          : { id: vehicleId as string, name: "Voiture Kangoo", plate: "215 TU 8730" };
  const driverOf = (driverId: unknown) =>
    driverId
      ? { id: driverId as string, name: driverId === SAMI.driver_id ? SAMI.name : "Hana M." }
      : null;

  /** A POST: the key served before gets its first answer again, and nothing is stored twice. */
  const post = (call: Call, queue: Queue, make: () => unknown): Reply => {
    const key = call.headers["idempotency-key"]!;
    const served = state.served.get(key);
    const answer = queue.shift();
    // "abort": the write is applied, its answer is lost.
    if (answer && answer !== "abort") return answer;
    const body = served ?? make();
    state.served.set(key, body);
    return answer ?? { status: 201, body };
  };

  const handler = (call: Call): Reply | undefined => {
    const { method, path } = call;
    const query = new URLSearchParams(call.search);
    const fleet = /^\/v1\/(vehicle-maintenance|equipment|fleet-expenses)(?:\/([^/]+))?$/.exec(path);
    const mileage = /^\/v1\/vehicles\/([^/]+)\/mileage(?:\/([^/]+))?$/.exec(path);
    if (!fleet && !mileage) return undefined;
    if (method === "GET") state.reads.push({ path, query });
    else
      state.writes.push({
        method,
        path,
        body: call.body,
        key: call.headers["idempotency-key"],
      });
    if (mileage) {
      const readingId = mileage[2];
      if (method === "GET") {
        // The cursor of the fake is the place of the next one.
        const from = Number(query.get("cursor") ?? 0);
        const to = from + Number(query.get("limit") ?? 50);
        return {
          status: 200,
          body: {
            items: state.readings.slice(from, to),
            next_cursor: to < state.readings.length ? String(to) : null,
          },
        };
      }
      if (method === "POST")
        return post(call, state.answers.mileage, () => {
          const sent = call.body as Schemas["MileageReadingCreate"];
          const made = {
            ...sent,
            replacement: sent.replacement ?? null,
            id: id("c1aa", n++),
            source: "typed" as const,
            can_remove: true,
          };
          state.readings.unshift(made);
          return made;
        });
      const refused = state.answers.mileage.shift();
      if (refused) return refused;
      state.readings = state.readings.filter((r) => r.id !== readingId);
      return { status: 204 };
    }
    const [, resource, itemId] = fleet!;
    if (resource === "vehicle-maintenance") {
      if (method === "GET") {
        const done = query.get("state") === "done";
        const vehicle = query.get("vehicle_id");
        return listOf(
          state.maintenance.filter(
            (m) => (m.state === "done") === done && (!vehicle || m.vehicle.id === vehicle),
          ),
        );
      }
      if (method === "POST")
        return post(call, state.answers.maintenance, () => {
          const { vehicle_id, ...sent } = call.body as Schemas["MaintenanceCreate"];
          const made = maintenance({
            ...(sent as Partial<Maintenance> & { work: string }),
            id: id("a1aa", n++),
            vehicle: refOf(vehicle_id)!,
            state: sent.done_on ? "done" : "planned",
          });
          state.maintenance.push(made);
          return made;
        });
      const at = state.maintenance.findIndex((m) => m.id === itemId);
      const answer = state.answers.maintenance.shift();
      if (answer) return answer;
      if (at < 0) return errorReply(404, "NOT_FOUND");
      if (method === "DELETE") {
        state.maintenance.splice(at, 1);
        return { status: 204 };
      }
      const change = call.body as Schemas["MaintenanceChange"];
      const next = { ...state.maintenance[at]!, ...change } as Maintenance;
      if (change.done_on) next.state = "done";
      state.maintenance[at] = next;
      return { status: 200, body: next };
    }
    if (resource === "equipment") {
      if (method === "GET") {
        const q = query.get("q")?.toLowerCase();
        return listOf(
          state.equipment.filter(
            (e) =>
              (!query.get("condition") || e.condition === query.get("condition")) &&
              (!query.get("vehicle_id") || e.vehicle?.id === query.get("vehicle_id")) &&
              (!query.get("driver_id") || e.driver?.id === query.get("driver_id")) &&
              (!q || `${e.name} ${e.reference}`.toLowerCase().includes(q)),
          ),
        );
      }
      const apply = (item: Equipment, sent: Schemas["EquipmentChange"]): Equipment => {
        const { driver_id, vehicle_id, ...rest } = sent;
        const next = { ...item, ...rest } as Equipment;
        if (driver_id !== undefined) next.driver = driverOf(driver_id);
        if (vehicle_id !== undefined) next.vehicle = refOf(vehicle_id);
        if (next.condition === "lost" || next.condition === "retired")
          Object.assign(next, { driver: null, vehicle: null });
        return next;
      };
      if (method === "POST")
        return post(call, state.answers.equipment, () => {
          const made = apply(
            {
              id: id("b1aa", n++),
              name: "",
              reference: null,
              driver: null,
              vehicle: null,
              condition: "good",
              note: null,
            },
            call.body as Schemas["EquipmentChange"],
          );
          state.equipment.push(made);
          return made;
        });
      const at = state.equipment.findIndex((e) => e.id === itemId);
      const answer = state.answers.equipment.shift();
      if (answer) return answer;
      if (at < 0) return errorReply(404, "NOT_FOUND");
      state.equipment[at] = apply(state.equipment[at]!, call.body as Schemas["EquipmentChange"]);
      return { status: 200, body: state.equipment[at] };
    }
    if (method === "GET") {
      const within = state.expenses.filter((e) => {
        const from = query.get("from");
        const to = query.get("to");
        return (
          (!from || e.spent_on >= from) &&
          (!to || e.spent_on <= to) &&
          (!query.get("vehicle_id") || e.vehicle?.id === query.get("vehicle_id")) &&
          (!query.get("category") || e.category === query.get("category")) &&
          (!query.get("receipt") || e.receipts.length === 0)
        );
      });
      return {
        status: 200,
        body: {
          items: within,
          next_cursor: null,
          total_millimes: within.reduce((sum, e) => sum + e.amount_millimes, 0),
          count: within.length,
        },
      };
    }
    if (method === "POST")
      return post(call, state.answers.expenses, () => {
        const { vehicle_id, ...sent } = call.body as Schemas["FleetExpenseCreate"];
        const made = expense({
          ...(sent as Partial<Expense> & { amount_millimes: number }),
          id: id("e1aa", n++),
          vehicle: refOf(vehicle_id),
        });
        state.expenses.unshift(made);
        return made;
      });
    const at = state.expenses.findIndex((e) => e.id === itemId);
    const answer = state.answers.expenses.shift();
    if (answer) return answer;
    if (at < 0) return errorReply(404, "NOT_FOUND");
    if (method === "DELETE") {
      state.expenses.splice(at, 1);
      return { status: 204 };
    }
    const { vehicle_id, ...sent } = call.body as Schemas["FleetExpenseChange"];
    const next = { ...state.expenses[at]!, ...(sent as Partial<Expense>) };
    if (vehicle_id !== undefined) next.vehicle = refOf(vehicle_id);
    state.expenses[at] = next;
    return { status: 200, body: next };
  };
  return { handler, state };
}

export type Upload = { key: string; body: string };

/** POST /v1/documents and the file of a receipt. A multipart body is not JSON: it is routed apart. `answers`: given in turn. */
export async function receipts(page: Page, costs: ReturnType<typeof costsFake>) {
  const state = { uploads: [] as Upload[], answers: [] as Reply[], opened: [] as string[] };
  await page.route(/\/v1\/documents(\/|\?|$)/, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      state.opened.push(path);
      return route.fulfill({
        status: 200,
        contentType: "application/pdf",
        body: "%PDF-1.4\n%%EOF",
      });
    }
    const body = request.postDataBuffer()?.toString("latin1") ?? "";
    state.uploads.push({ key: request.headers()["idempotency-key"]!, body });
    const answer = state.answers.shift();
    if (answer === "abort") return route.abort("connectionfailed");
    if (answer)
      return route.fulfill({
        status: answer.status,
        contentType: "application/json",
        body: JSON.stringify(answer.body),
      });
    const linkId = /name="link_id"\r\n\r\n([^\r]+)/.exec(body)![1]!;
    const name = /filename="([^"]+)"/.exec(body)![1]!;
    const item = costs.state.expenses.find((e) => e.id === linkId)!;
    item.receipts.push({
      id: id("d0cc", state.uploads.length + 1),
      name,
      content_type: "image/png",
    });
    return route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({
        source: "upload",
        id: DOC_RECEIPT,
        kind: "expense_receipt",
        name,
        content_type: "image/png",
        link: { type: "expense", id: linkId, label: item.spent_on },
        added_at: NOW,
        keep_months: 120,
        expires_on: null,
        can_remove: false,
      }),
    });
  });
  return state;
}
