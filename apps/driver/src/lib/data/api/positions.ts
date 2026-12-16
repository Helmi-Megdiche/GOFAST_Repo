import type { DriverAuthPort, PositionItem, PositionPort } from "../ports";
import { createApiClient, type ApiClientOptions } from "./client";
import { asErrorBody } from "./errors";

/**
 * The API adapter of positions (LIV-02, R305), on the `missions` domain like the duty switch. `POST /v1/positions`: 200 ok; 400 on
 * `items[n].occurred_at` drops those items; 409 (`eventReused`) drops the batch; 401 and 403 end the sending; a lost answer or a 5xx
 * keeps the points. A 400 without a readable index drops the whole batch (else the same bad batch would be sent forever).
 */
export function createApiPositions(
  auth: Pick<DriverAuthPort, "currentSession">,
  options: ApiClientOptions = {},
): PositionPort {
  const client = createApiClient(options);
  return {
    async send(driverId, items: PositionItem[]) {
      if (auth.currentSession()?.driverId !== driverId) return { kind: "ended" };
      try {
        const { data, response, error } = await client.POST("/v1/positions", {
          body: {
            items: items.map((i) => ({
              event_id: i.eventId,
              occurred_at: i.occurredAt,
              lat: i.lat,
              lng: i.lng,
              accuracy_m: i.accuracyM,
            })),
          },
        });
        if (response.status === 200 && data && typeof data.recorded === "number")
          return { kind: "ok", recorded: data.recorded, ignored: data.ignored };
        if (response.status === 400) {
          const indexes = (asErrorBody(error)?.error.fields ?? [])
            .map((f) => /^items\[(\d+)\]/.exec(f.name)?.[1])
            .filter((n): n is string => n !== undefined)
            .map(Number)
            .filter((n) => n < items.length);
          return {
            kind: "invalid",
            indexes: indexes.length > 0 ? indexes : items.map((_, n) => n),
          };
        }
        if (response.status === 409) return { kind: "conflict" };
        if (response.status === 401 || response.status === 403) return { kind: "ended" };
        return { kind: "unavailable" };
      } catch {
        return { kind: "unavailable" };
      }
    },
  };
}
