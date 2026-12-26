import type { Locale } from "@fastgo/i18n";
import type { ApiClient } from "./api";
import { todayTunis } from "./dates";
import type { LabelFormat } from "./label-format";

// ZB7 BO-08 (mockup A02 "Imprimer les étiquettes"): the orders ticked on the list, and their labels in one PDF.

/** The route's limit (`order_id`, maxItems). */
export const MAX_LABEL_ORDERS = 50;

/** Ticks or unticks one order. A full selection takes no more. */
export function toggleOrder(selected: string[], id: string): string[] {
  if (selected.includes(id)) return selected.filter((s) => s !== id);
  return selected.length < MAX_LABEL_ORDERS ? [...selected, id] : selected;
}

/** The state of the header checkbox, over the printable rows of the page. */
export function pageTick(selected: string[], printable: string[]): "none" | "some" | "all" {
  const ticked = printable.filter((id) => selected.includes(id)).length;
  return ticked === 0 ? "none" : ticked === printable.length ? "all" : "some";
}

/** The header checkbox: ticks the rest of the page, as far as there is room; with nothing left to add, unticks the page. */
export function togglePage(selected: string[], printable: string[]): string[] {
  const room = MAX_LABEL_ORDERS - selected.length;
  const added = printable.filter((id) => !selected.includes(id)).slice(0, room);
  return added.length > 0
    ? [...selected, ...added]
    : selected.filter((id) => !printable.includes(id));
}

/** After a read: a row of the page with nothing left to print leaves the selection. The same array when none does. */
export function dropUnprintable(
  selected: string[],
  rows: { id: string; printable: boolean }[],
): string[] {
  const gone = new Set(rows.filter((r) => !r.printable).map((r) => r.id));
  return selected.some((id) => gone.has(id)) ? selected.filter((id) => !gone.has(id)) : selected;
}

export const labelsFileName = (now: Date): string => `etiquettes-${todayTunis(now)}.pdf`;

export type LabelsAnswer =
  | { status: "ok"; blob: Blob }
  | { status: "nothingToPrint" | "notFound" | "forbidden" | "unauthorized" | "unavailable" };

/** GET /v1/parcel-labels with `order_id` repeated. */
export async function fetchOrderLabels(
  client: ApiClient,
  ids: string[],
  lang: Locale,
  format: LabelFormat,
): Promise<LabelsAnswer> {
  try {
    const { data, error, response } = await client.GET("/v1/parcel-labels", {
      params: { query: { order_id: ids, lang, format } },
      querySerializer: { array: { style: "form", explode: true } },
      parseAs: "blob",
    });
    if (response.ok && data !== undefined) return { status: "ok", blob: data as unknown as Blob };
    if (response.status === 401) return { status: "unauthorized" };
    if (response.status === 403) return { status: "forbidden" };
    if (response.status === 404) return { status: "notFound" };
    const reasons = (error as { error?: { fields?: { reason?: string }[] } } | undefined)?.error
      ?.fields;
    if (response.status === 409 && reasons?.some((f) => f.reason === "noParcelToLabel"))
      return { status: "nothingToPrint" };
    return { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}
