import type { components } from "@fastgo/contract";
import type { Locale } from "@fastgo/i18n";
import { listAnswer, type ListAnswer } from "./answers";
import type { ApiClient } from "./api";
import { parseKm, sendFleet, type FleetErrors } from "./fleet-write";

// GES-07: the readings of a vehicle's odometer, typed here or taken from an expense or a maintenance.

export type MileageReading = components["schemas"]["MileageReading"];
export type MileageCreate = components["schemas"]["MileageReadingCreate"];

export async function fetchMileage(
  client: ApiClient,
  id: string,
  limit: number,
  cursor?: string,
): Promise<ListAnswer<MileageReading>> {
  try {
    const { data, response } = await client.GET("/v1/vehicles/{id}/mileage", {
      params: { path: { id }, query: cursor ? { limit, cursor } : { limit } },
    });
    return listAnswer(response, data);
  } catch {
    return { status: "unavailable" };
  }
}

export type MileageForm = {
  read_on: string;
  km: string;
  /** The odometer was replaced: the two fields below are sent with `km`, what the new one shows. */
  replaced?: boolean;
  previous_km?: string;
  reason?: string;
};

/** The largest reason of a replacement (the contract's OdometerReplacement). */
export const REASON_MAX = 200;

export function mileageBody(
  form: MileageForm,
  locale: Locale,
  today: string,
): { body: MileageCreate } | { errors: FleetErrors } {
  const errors: FleetErrors = {};
  const km = parseKm(form.km, locale);
  if (km === null) errors.km = "kmInvalid";
  if (!form.read_on) errors.read_on = "dayRequired";
  else if (form.read_on > today) errors.read_on = "futureDate";
  const previous = form.replaced ? parseKm(form.previous_km ?? "", locale) : null;
  const reason = (form.reason ?? "").trim();
  if (form.replaced) {
    if (previous === null) errors["replacement.previous_km"] = "kmInvalid";
    if (!reason) errors["replacement.reason"] = "reasonRequired";
  }
  if (Object.keys(errors).length) return { errors };
  const replacement = form.replaced ? { replacement: { previous_km: previous!, reason } } : {};
  return { body: { read_on: form.read_on, km: km!, ...replacement } };
}

export const addMileage = (client: ApiClient, id: string, body: MileageCreate, key: string) =>
  sendFleet(
    () =>
      client.POST("/v1/vehicles/{id}/mileage", {
        params: { path: { id }, header: { "Idempotency-Key": key } },
        body,
      }),
    ["read_on", "km", "replacement.previous_km", "replacement.reason"],
  );

export const removeMileage = (client: ApiClient, id: string, readingId: string) =>
  sendFleet(
    () =>
      client.DELETE("/v1/vehicles/{id}/mileage/{reading_id}", {
        params: { path: { id, reading_id: readingId } },
      }),
    [],
  );
