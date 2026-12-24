import type { components } from "@fastgo/contract";
import { equipmentCanBeHeld, type EquipmentCondition } from "@fastgo/domain";
import { listAnswer, type ListAnswer } from "./answers";
import type { ApiClient } from "./api";
import type { EquipmentFilters } from "./fleet-view";
import { orNull, sendFleet, type FleetErrors } from "./fleet-write";

// GES-07 (A27, tab Matériel): who holds what, and in which condition. Never deleted: retired.

export type Equipment = components["schemas"]["Equipment"];
export type EquipmentCreate = components["schemas"]["EquipmentCreate"];
export type EquipmentChange = components["schemas"]["EquipmentChange"];

export async function fetchEquipment(
  client: ApiClient,
  f: EquipmentFilters,
  cursor?: string,
): Promise<ListAnswer<Equipment>> {
  try {
    const { data, response } = await client.GET("/v1/equipment", {
      params: {
        query: {
          ...(f.condition ? { condition: f.condition } : {}),
          ...(f.vehicle ? { vehicle_id: f.vehicle } : {}),
          ...(f.driver ? { driver_id: f.driver } : {}),
          ...(f.q ? { q: f.q } : {}),
          ...(cursor ? { cursor } : {}),
        },
      },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export type Holder = "none" | "driver" | "vehicle";
export type EquipmentForm = {
  name: string;
  reference: string;
  holder: Holder;
  driver_id: string;
  vehicle_id: string;
  condition: EquipmentCondition;
  note: string;
};

export const equipmentForm = (item: Equipment | null): EquipmentForm => ({
  name: item?.name ?? "",
  reference: item?.reference ?? "",
  holder: item?.driver ? "driver" : item?.vehicle ? "vehicle" : "none",
  driver_id: item?.driver?.id ?? "",
  vehicle_id: item?.vehicle?.id ?? "",
  condition: item?.condition ?? "good",
  note: item?.note ?? "",
});

export const EQUIPMENT_FIELDS = [
  "name",
  "reference",
  "driver_id",
  "vehicle_id",
  "condition",
  "note",
] as const;

export function equipmentBody(
  form: EquipmentForm,
): { body: EquipmentCreate } | { errors: FleetErrors } {
  const errors: FleetErrors = {};
  const name = form.name.trim();
  if (!name) errors.name = "nameRequired";
  // A lost or retired item has no holder.
  const holder = equipmentCanBeHeld(form.condition) ? form.holder : "none";
  if (holder === "driver" && !form.driver_id) errors.driver_id = "driverRequired";
  if (holder === "vehicle" && !form.vehicle_id) errors.vehicle_id = "vehicleRequired";
  if (Object.keys(errors).length) return { errors };
  return {
    body: {
      name,
      reference: orNull(form.reference),
      driver_id: holder === "driver" ? form.driver_id : null,
      vehicle_id: holder === "vehicle" ? form.vehicle_id : null,
      condition: form.condition,
      note: orNull(form.note),
    },
  };
}

export const createEquipment = (client: ApiClient, body: EquipmentCreate, key: string) =>
  sendFleet(
    () => client.POST("/v1/equipment", { params: { header: { "Idempotency-Key": key } }, body }),
    EQUIPMENT_FIELDS,
  );

export const updateEquipment = (client: ApiClient, id: string, body: EquipmentChange) =>
  sendFleet(
    () => client.PATCH("/v1/equipment/{id}", { params: { path: { id } }, body }),
    EQUIPMENT_FIELDS,
  );
