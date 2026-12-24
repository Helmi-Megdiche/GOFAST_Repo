import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, type ListAnswer } from "./answers";
import type { ApiClient } from "./api";
import { formatKm, orNull, parseKm, sendFleet, type FleetErrors } from "./fleet-write";

// GES-07 (A27, tab Entretiens): the planned and done maintenance. The state (late, soon) comes from the API.

export type Maintenance = components["schemas"]["Maintenance"];
export type MaintenanceCreate = components["schemas"]["MaintenanceCreate"];
export type MaintenanceChange = components["schemas"]["MaintenanceChange"];

export async function fetchMaintenance(
  client: ApiClient,
  query: { state: "todo" | "done"; vehicle_id?: string; limit?: number },
  cursor?: string,
): Promise<ListAnswer<Maintenance>> {
  try {
    const { data, response } = await client.GET("/v1/vehicle-maintenance", {
      params: { query: { ...query, ...(cursor ? { cursor } : {}) } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export type MaintenanceForm = {
  vehicle_id: string;
  work: string;
  due_on: string;
  due_km: string;
  done_on: string;
  done_km: string;
  note: string;
};

export const EMPTY_MAINTENANCE: MaintenanceForm = {
  vehicle_id: "",
  work: "",
  due_on: "",
  due_km: "",
  done_on: "",
  done_km: "",
  note: "",
};

export const maintenanceForm = (m: Maintenance | null, locale: Locale): MaintenanceForm =>
  m
    ? {
        vehicle_id: m.vehicle.id,
        work: m.work,
        due_on: m.due_on ?? "",
        due_km: m.due_km === null ? "" : formatKm(m.due_km, locale),
        done_on: m.done_on ?? "",
        done_km: m.done_km === null ? "" : formatKm(m.done_km, locale),
        note: m.note ?? "",
      }
    : EMPTY_MAINTENANCE;

export const MAINTENANCE_FIELDS = Object.keys(EMPTY_MAINTENANCE);

export function maintenanceBody(
  form: MaintenanceForm,
  locale: Locale,
  today: string,
): { body: MaintenanceCreate } | { errors: FleetErrors } {
  const errors: FleetErrors = {};
  if (!form.vehicle_id) errors.vehicle_id = "vehicleRequired";
  const work = form.work.trim();
  if (!work) errors.work = "workRequired";
  const km = (name: "due_km" | "done_km") => {
    if (!form[name].trim()) return null;
    const value = parseKm(form[name], locale);
    if (value === null) errors[name] = "kmInvalid";
    return value;
  };
  const due_km = km("due_km");
  const done_km = km("done_km");
  if (form.done_on > today) errors.done_on = "futureDate";
  if (!form.done_on) {
    if (done_km !== null) errors.done_km = "doneDayRequired";
    if (!form.due_on && !form.due_km.trim()) errors.due_on = "dueRequired";
  }
  if (Object.keys(errors).length) return { errors };
  return {
    body: {
      vehicle_id: form.vehicle_id,
      work,
      due_on: form.due_on || null,
      due_km,
      done_on: form.done_on || null,
      done_km,
      note: orNull(form.note),
    },
  };
}

export const createMaintenance = (client: ApiClient, body: MaintenanceCreate, key: string) =>
  sendFleet(
    () =>
      client.POST("/v1/vehicle-maintenance", {
        params: { header: { "Idempotency-Key": key } },
        body,
      }),
    MAINTENANCE_FIELDS,
  );

export const updateMaintenance = (client: ApiClient, id: string, body: MaintenanceChange) =>
  sendFleet(
    () => client.PATCH("/v1/vehicle-maintenance/{id}", { params: { path: { id } }, body }),
    MAINTENANCE_FIELDS,
  );

export const removeMaintenance = (client: ApiClient, id: string) =>
  sendFleet(() => client.DELETE("/v1/vehicle-maintenance/{id}", { params: { path: { id } } }), []);
