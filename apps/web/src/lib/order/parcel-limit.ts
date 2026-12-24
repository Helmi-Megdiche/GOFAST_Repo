import type { ParcelTypeCode } from "@fastgo/domain";
import type { Catalog } from "../data/ports";
import { parseWeightG } from "./schemas";

/**
 * The weight limit in grams of the chosen type when the typed weight is above it, else null. With
 * no limit, type or catalog nothing is refused here: the API decides (FE-03).
 */
export function overWeightG(
  catalog: Pick<Catalog, "parcelTypes"> | null,
  type: ParcelTypeCode | null | undefined,
  weight: string,
): number | null {
  const max = catalog?.parcelTypes.find((item) => item.code === type)?.maxWeightG ?? null;
  const grams = parseWeightG(weight);
  return max !== null && grams !== null && grams > max ? max : null;
}
