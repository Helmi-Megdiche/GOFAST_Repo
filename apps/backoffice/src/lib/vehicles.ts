import type { components } from "@fastgo/contract";
import { failureOf, readOne, type Failure, type OneAnswer } from "./answers";
import type { ApiClient } from "./api";
import { readAll, type VehicleKind } from "./drivers";

// GES-03 (R302, DR19, screen A27): the reads and writes of the fleet, mapped to what a screen does with them. No date is compared in the
// browser: the state of a paper and its days come from the API (`papers`, `renewals`).

export type Vehicle = components["schemas"]["Vehicle"];
export type VehicleCreate = components["schemas"]["VehicleCreate"];
export type VehicleChange = components["schemas"]["VehicleChange"];
export type VehiclePaper = components["schemas"]["VehiclePaper"];

export const VEHICLE_PAPERS = ["insurance", "inspection"] as const satisfies VehiclePaper[];

/** From this many days left a paper is red, not amber (GES-03: the second alert is 7 days before). */
export const PAPER_URGENT_DAYS = 7;

export type PaperLevel =
  | { kind: "valid"; until: string }
  /** Ends in 30 days or less (`renewals`): `soon` is amber, `urgent` (7 or less, 0 is today) is red. */
  | { kind: "soon" | "urgent"; days: number }
  | { kind: "expired" | "missing" };

export function paperLevel(
  vehicle: Pick<Vehicle, "papers" | "renewals" | "insurance_until" | "inspection_until">,
  paper: VehiclePaper,
): PaperLevel {
  const state = vehicle.papers[paper];
  if (state !== "ok") return { kind: state };
  const renewal = vehicle.renewals.find((r) => r.paper === paper);
  if (!renewal) return { kind: "valid", until: vehicle[`${paper}_until`]! };
  const days = renewal.days_left;
  return { kind: days <= PAPER_URGENT_DAYS ? "urgent" : "soon", days };
}

/** A vehicle with a red paper: its row is tinted, and its badge says why. */
export const isRed = (vehicle: Parameters<typeof paperLevel>[0]): boolean =>
  VEHICLE_PAPERS.some((paper) => {
    const { kind } = paperLevel(vehicle, paper);
    return kind === "urgent" || kind === "expired" || kind === "missing";
  });

export type VehiclesAnswer =
  | {
      status: "ok";
      items: Vehicle[];
      nextCursor: string | null;
      renewalsTotal: number;
      maintenanceTotal: number;
    }
  | { status: "rejected" }
  | Failure;

/** GET /v1/vehicles, one page. A 400 is a stale cursor: the screen starts again from the first page. */
export async function fetchVehicles(
  client: ApiClient,
  inService: boolean,
  cursor: string | null,
): Promise<VehiclesAnswer> {
  try {
    const { data, response } = await client.GET("/v1/vehicles", {
      params: { query: { in_service: inService, limit: 20, ...(cursor ? { cursor } : {}) } },
    });
    if (response.ok && data)
      return {
        status: "ok",
        items: data.items,
        nextCursor: data.next_cursor,
        renewalsTotal: data.renewals_total,
        maintenanceTotal: data.maintenance_total,
      };
    if (response.status === 400) return { status: "rejected" };
    return { status: failureOf(response.status) };
  } catch {
    return { status: "unavailable" };
  }
}

export type AllVehiclesAnswer = { status: "ok"; vehicles: Vehicle[] } | Failure;

/** Every vehicle, in service or not, for the choice of a vehicle (GES-07). */
export async function fetchAllVehicles(client: ApiClient): Promise<AllVehiclesAnswer> {
  try {
    const all = await readAll<Vehicle>(async (cursor) => {
      const { data, response } = await client.GET("/v1/vehicles", {
        params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
      });
      return { ok: response.ok, status: response.status, page: data };
    });
    return "items" in all ? { status: "ok", vehicles: all.items } : all;
  } catch {
    return { status: "unavailable" };
  }
}

export const fetchVehicle = (client: ApiClient, id: string): Promise<OneAnswer<Vehicle>> =>
  readOne(() => client.GET("/v1/vehicles/{id}", { params: { path: { id } } }));

// ---- The form ---------------------------------------------------------------------------------------------------------------------

/** The fields as typed: `""` is empty. */
export type VehicleForm = {
  kind: VehicleKind | "";
  plate: string;
  name: string;
  driverId: string;
  insurance: string;
  inspection: string;
};

export const EMPTY_FORM: VehicleForm = {
  kind: "",
  plate: "",
  name: "",
  driverId: "",
  insurance: "",
  inspection: "",
};

export const formFromVehicle = (v: Vehicle): VehicleForm => ({
  kind: v.kind ?? "",
  plate: v.plate ?? "",
  name: v.name ?? "",
  driverId: v.driver?.id ?? "",
  insurance: v.insurance_until ?? "",
  inspection: v.inspection_until ?? "",
});

/** The names of the fields, as the API names them. */
export const VEHICLE_FIELDS = [
  "kind",
  "plate",
  "name",
  "driver_id",
  "insurance_until",
  "inspection_until",
] as const;
export type VehicleField = (typeof VEHICLE_FIELDS)[number];

/** What is said under a field: the key under `backoffice.fleet.form.errors`. */
export type FieldError =
  | "kindMissing"
  | "plateMissing"
  | "plateTaken"
  | "plateInvalid"
  | "driverNotFound"
  | "driverHasVehicle"
  | "outOfService"
  | "name"
  | "kind"
  | "date"
  | "dateIncomplete";
export type FieldErrors = Partial<Record<VehicleField, FieldError>>;

/** A plate as the API stores it: trimmed, single spaces, capital letters. */
const plateAsStored = (plate: string): string => plate.trim().replace(/\s+/g, " ").toUpperCase();

const orNull = (value: string): string | null => (value === "" ? null : value);

export function createBody(form: VehicleForm): { body: VehicleCreate } | { errors: FieldErrors } {
  const plate = form.plate.trim();
  if (form.kind === "" || plate === "")
    return {
      errors: {
        ...(form.kind === "" ? { kind: "kindMissing" as const } : {}),
        ...(plate === "" ? { plate: "plateMissing" as const } : {}),
      },
    };
  return {
    body: {
      kind: form.kind,
      plate,
      name: orNull(form.name.trim()),
      driver_id: orNull(form.driverId),
      insurance_until: orNull(form.insurance),
      inspection_until: orNull(form.inspection),
    },
  };
}

/**
 * The PATCH body: only the fields that differ from the vehicle. `null` when nothing changed (nothing is sent). A plate or a kind cannot be
 * emptied: left empty on a vehicle that never had one, it is not sent.
 * `unsure`: the fields of a save whose answer never came. The server may hold them already, so they are sent whatever the form says now,
 * also when the old value was typed back.
 */
export function changeBody(
  vehicle: Vehicle,
  form: VehicleForm,
  unsure: ReadonlySet<string> = new Set(),
): { body: VehicleChange | null } | { errors: FieldErrors } {
  const body: VehicleChange = {};
  const plate = plateAsStored(form.plate);
  if (plate === "" && (vehicle.plate !== null || unsure.has("plate")))
    return { errors: { plate: "plateMissing" } };
  if (plate !== "" && (plate !== vehicle.plate || unsure.has("plate")))
    body.plate = form.plate.trim();
  if (form.kind === "" && unsure.has("kind")) return { errors: { kind: "kind" } };
  if (form.kind !== "" && (form.kind !== vehicle.kind || unsure.has("kind"))) body.kind = form.kind;
  const name = orNull(form.name.trim());
  if (name !== vehicle.name || unsure.has("name")) body.name = name;
  const driver = orNull(form.driverId);
  if (driver !== (vehicle.driver?.id ?? null) || unsure.has("driver_id")) body.driver_id = driver;
  const insurance = orNull(form.insurance);
  if (insurance !== vehicle.insurance_until || unsure.has("insurance_until"))
    body.insurance_until = insurance;
  const inspection = orNull(form.inspection);
  if (inspection !== vehicle.inspection_until || unsure.has("inspection_until"))
    body.inspection_until = inspection;
  return { body: Object.keys(body).length === 0 ? null : body };
}

// ---- Writes -----------------------------------------------------------------------------------------------------------------------

export type WriteAnswer =
  | { status: "ok"; vehicle: Vehicle }
  /** Refused with nothing written: `errors` under their fields, `form` for anything else the answer names. */
  | { status: "refused"; errors: FieldErrors; form: boolean }
  | { status: "unauthorized" | "forbidden" | "notFound" | "busy" | "unavailable" | "unsure" };

type ErrorBody = { error?: { fields?: { name: string; reason: string }[] } } | undefined;

/** The reasons of a 422 or a 409 that have their own words. */
const REASONS: Partial<Record<string, FieldError>> = {
  "plate:plateTaken": "plateTaken",
  "driver_id:driverNotFound": "driverNotFound",
  "driver_id:driverHasVehicle": "driverHasVehicle",
  "driver_id:outOfService": "outOfService",
};

/** What a 400 says on each field. */
const INVALID: Record<VehicleField, FieldError> = {
  kind: "kind",
  plate: "plateInvalid",
  name: "name",
  driver_id: "driverNotFound",
  insurance_until: "date",
  inspection_until: "date",
};

export function writeRefusal(
  status: number,
  body: unknown,
): Exclude<WriteAnswer, { status: "ok" }> {
  const fields = (body as ErrorBody)?.error?.fields ?? [];
  if (status === 409 && fields.some((f) => f.name === "request" && f.reason === "busy"))
    return { status: "busy" };
  if (status === 400 || status === 409 || status === 422) {
    const errors: FieldErrors = {};
    let form = fields.length === 0;
    for (const { name, reason } of fields) {
      const field = VEHICLE_FIELDS.find((f) => f === name);
      const error = status === 400 && field ? INVALID[field] : REASONS[`${name}:${reason}`];
      if (field && error) errors[field] = error;
      else form = true;
    }
    return { status: "refused", errors, form };
  }
  if (status === 404) return { status: "notFound" };
  // A cut at the gateway: the write may have been applied.
  if (status === 502 || status === 504) return { status: "unsure" };
  const failure = failureOf(status);
  return { status: failure };
}

async function write(
  send: () => Promise<{ data?: Vehicle; error?: unknown; response: Response }>,
): Promise<WriteAnswer> {
  try {
    const { data, error, response } = await send();
    if (response.ok && data) return { status: "ok", vehicle: data };
    return writeRefusal(response.status, error);
  } catch {
    return { status: "unsure" };
  }
}

/** POST /v1/vehicles (DR19). Not replayed: after `unsure` the vehicle may exist, and a second send would answer `plateTaken`. */
export const createVehicle = (client: ApiClient, body: VehicleCreate) =>
  write(() => client.POST("/v1/vehicles", { body }));

/** PATCH /v1/vehicles/{id} (DR19). Replay by state: the same body can be sent again. */
export const updateVehicle = (client: ApiClient, id: string, body: VehicleChange) =>
  write(() => client.PATCH("/v1/vehicles/{id}", { params: { path: { id } }, body }));
