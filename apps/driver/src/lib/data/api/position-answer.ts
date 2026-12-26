import type { components } from "@fastgo/contract";
import type { PositionItem, PositionSendResult } from "../ports";
import { asErrorBody } from "./errors";

/** The body and the reading of `POST /v1/positions`, shared by the browser adapter and the native one. */
export function positionBody(items: PositionItem[]): components["schemas"]["PositionBatch"] {
  return {
    items: items.map((i) => ({
      event_id: i.eventId,
      occurred_at: i.occurredAt,
      lat: i.lat,
      lng: i.lng,
      accuracy_m: i.accuracyM,
    })),
  };
}

/** `status` null: the answer was lost. */
export function positionResult(
  status: number | null,
  body: unknown,
  items: PositionItem[],
): PositionSendResult {
  if (status === 200) {
    const data = body as { recorded?: unknown; ignored?: unknown } | null | undefined;
    if (data && typeof data.recorded === "number")
      return { kind: "ok", recorded: data.recorded, ignored: data.ignored as number };
  }
  if (status === 400) {
    const bad = (asErrorBody(body)?.error.fields ?? [])
      .map((f) => ({ n: Number(/^items\[(\d+)\]/.exec(f.name)?.[1] ?? NaN), reason: f.reason }))
      .filter((f) => f.n < items.length);
    if (bad.length === 0) return { kind: "invalid", indexes: items.map((_, n) => n) };
    return {
      kind: "invalid",
      indexes: bad.map((f) => f.n),
      ...(bad.every((f) => f.reason === "inTheFuture") ? { ahead: true } : {}),
    };
  }
  if (status === 409) return { kind: "conflict" };
  if (status === 401 || status === 403) return { kind: "ended" };
  return { kind: "unavailable" };
}
