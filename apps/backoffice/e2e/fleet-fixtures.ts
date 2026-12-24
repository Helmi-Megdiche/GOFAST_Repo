import type { components } from "@fastgo/contract";
import { costsFake } from "./fleet-costs-fixtures";
import { DRIVERS, READY, SAMI, errorReply, paperStates } from "./drivers-fixtures";
import type { Call } from "./helpers";

// Fake vehicles for the back-office e2e (GES-03). Typed on the contract. Fake names and plates only. Their papers are counted from
// drivers-fixtures' today (15 December 2026): no real clock.

type Vehicle = components["schemas"]["Vehicle"];
type DriverListItem = components["schemas"]["DriverListItem"];
type Reply = { status: number; body?: unknown } | "abort";

const TODAY = "2026-12-15";
const daysLeft = (until: string) =>
  Math.round((Date.parse(until) - Date.parse(TODAY)) / 86_400_000);

/** `papers` and `renewals` as the API derives them from the dates. */
function states(v: Pick<Vehicle, "insurance_until" | "inspection_until">) {
  const stateOf = (until: string | null) =>
    until === null ? "missing" : daysLeft(until) < 0 ? "expired" : "ok";
  return {
    papers: {
      insurance: stateOf(v.insurance_until),
      inspection: stateOf(v.inspection_until),
    } as Vehicle["papers"],
    renewals: (["insurance", "inspection"] as const)
      .flatMap((paper) => {
        const until = v[`${paper}_until`];
        return until !== null && daysLeft(until) <= 30
          ? [{ paper, until, days_left: daysLeft(until) }]
          : [];
      })
      .sort((a, b) => a.days_left - b.days_left),
  };
}

type Records = "mileage_km" | "mileage_on" | "next_maintenance";
type Bare = Omit<Vehicle, "papers" | "renewals" | Records> & Partial<Pick<Vehicle, Records>>;
const vehicle = (v: Bare): Vehicle => ({
  mileage_km: null,
  mileage_on: null,
  next_maintenance: null,
  ...v,
  ...states(v),
});
const next = (
  work: string,
  state: "planned" | "soon" | "overdue",
  due_km: number | null,
  due_on: string | null = null,
) => ({ id: "3a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0e00", work, due_on, due_km, state });

export const V_SAMI = SAMI.vehicle!.id;
export const V_READY = READY.vehicle!.id;
export const V_MEHDI = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c03";
export const V_BARE = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c05";
export const V_RETIRED = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c06";
export const V_NEW = "8b1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0c07";
export const D_MEHDI = "6f1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d05";

export const MEHDI: DriverListItem = {
  ...SAMI,
  driver_id: D_MEHDI,
  name: "Mehdi B.",
  phone: "+21622123456",
  zones: [],
  vehicle: { id: V_MEHDI, name: "Moto Sym", plate: "118 TU 9921" },
  insurance_until: "2026-12-22",
  inspection_until: "2027-07-02",
  ...paperStates({
    licence_until: SAMI.licence_until,
    insurance_until: "2026-12-22",
    inspection_until: "2027-07-02",
  }),
};

/** In the API's order: a missing date first, then the soonest end. */
export const VEHICLES: Vehicle[] = [
  vehicle({
    id: V_BARE,
    name: null,
    kind: "utilitaire_leger",
    plate: null,
    in_service: true,
    driver: null,
    insurance_until: null,
    inspection_until: "2026-12-14",
  }),
  vehicle({
    id: V_MEHDI,
    name: "Moto Sym",
    kind: "moto",
    plate: "118 TU 9921",
    in_service: true,
    driver: { id: D_MEHDI, name: "Mehdi B." },
    insurance_until: "2026-12-22",
    inspection_until: "2027-07-02",
    mileage_km: 22_905,
    mileage_on: "2026-12-20",
    next_maintenance: next("Freins avant", "overdue", 22_500),
  }),
  vehicle({
    id: V_READY,
    name: "Voiture Kangoo",
    kind: "voiture",
    plate: "215 TU 8730",
    in_service: true,
    driver: { id: READY.driver_id, name: READY.name },
    insurance_until: "2027-06-18",
    inspection_until: "2027-03-05",
    mileage_km: 64_010,
    mileage_on: "2026-12-18",
    next_maintenance: next("Vidange", "soon", 64_500, "2027-01-10"),
  }),
  vehicle({
    id: V_SAMI,
    name: "Moto Sym",
    kind: "moto",
    plate: "123 TU 4567",
    in_service: true,
    driver: { id: SAMI.driver_id, name: SAMI.name },
    insurance_until: "2027-05-14",
    inspection_until: "2027-01-12",
    mileage_km: 18_240,
    mileage_on: "2026-12-12",
    next_maintenance: next("Vidange", "planned", 20_000),
  }),
  vehicle({
    id: V_RETIRED,
    name: "Scooter Peugeot",
    kind: "scooter",
    plate: "99 TU 100",
    in_service: false,
    driver: null,
    insurance_until: "2026-10-01",
    inspection_until: "2027-04-01",
  }),
];

/**
 * A stateful fake of /v1/vehicles and of the drivers list behind the driver choice. `create` and `patch` are replies given in turn
 * instead of doing the write (the last one repeats).
 */
export function fleetFake(
  options: {
    vehicles?: Vehicle[];
    create?: Reply[];
    patch?: Reply[];
    list?: (query: URLSearchParams) => Reply | undefined;
  } = {},
) {
  const state = {
    vehicles: (options.vehicles ?? VEHICLES).map((v) => ({ ...v })),
    lists: [] as URLSearchParams[],
    creates: [] as unknown[],
    patches: [] as unknown[],
  };
  const records = costsFake();
  let createN = 0;
  let patchN = 0;
  const drivers = [...DRIVERS, MEHDI];
  const driverOf = (id: unknown) => {
    const found = drivers.find((d) => d.driver_id === id);
    return found ? { id: found.driver_id, name: found.name } : null;
  };
  const handler = (call: Call): Reply | undefined => {
    if (call.method === "GET" && call.path === "/v1/drivers")
      return { status: 200, body: { items: drivers, next_cursor: null, renewals_total: 0 } };
    if (call.method === "GET" && call.path === "/v1/vehicles") {
      const query = new URLSearchParams(call.search);
      state.lists.push(query);
      const own = options.list?.(query);
      if (own) return own;
      const inService = query.get("in_service");
      return {
        status: 200,
        body: {
          items: state.vehicles.filter((v) => !inService || String(v.in_service) === inService),
          next_cursor: null,
          renewals_total: state.vehicles
            .filter((v) => v.in_service)
            .reduce((n, v) => n + v.renewals.length, 0),
          maintenance_total: state.vehicles.filter(
            (v) => v.in_service && v.next_maintenance && v.next_maintenance.state !== "planned",
          ).length,
        },
      };
    }
    if (call.method === "POST" && call.path === "/v1/vehicles") {
      state.creates.push(call.body);
      const reply = options.create?.[Math.min(createN++, options.create.length - 1)];
      if (reply) return reply;
      const { driver_id, ...sent } = call.body as Bare & { driver_id: string | null };
      const made = vehicle({ ...sent, id: V_NEW, in_service: true, driver: driverOf(driver_id) });
      state.vehicles.push(made);
      return { status: 201, body: made };
    }
    const id = /^\/v1\/vehicles\/([^/]+)$/.exec(call.path)?.[1];
    // GES-07: the other tabs and the cards of a vehicle's page.
    if (!id) return records.handler(call);
    const at = state.vehicles.findIndex((v) => v.id === id);
    if (at < 0) return errorReply(404, "NOT_FOUND");
    if (call.method === "GET") return { status: 200, body: state.vehicles[at] };
    if (call.method === "PATCH") {
      state.patches.push(call.body);
      const reply = options.patch?.[Math.min(patchN++, options.patch.length - 1)];
      if (reply) return reply;
      const { driver_id, ...sent } = call.body as Partial<Bare> & { driver_id?: string | null };
      const next: Bare = { ...state.vehicles[at]!, ...sent };
      if (driver_id !== undefined) next.driver = driverOf(driver_id);
      if (next.in_service === false) next.driver = null;
      state.vehicles[at] = vehicle(next);
      return { status: 200, body: state.vehicles[at] };
    }
    return undefined;
  };
  return { handler, state };
}
