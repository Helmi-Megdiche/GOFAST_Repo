import { LABEL_PRINTABLE, type ParcelStatus } from "@fastgo/domain";
import type { Locale } from "@fastgo/i18n/locales";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { labelsModel, type LabelOrder } from "./model.ts";
import { render } from "./render.ts";

// PRO-06 (P09, MER8): parcel labels, one A6 page each, made on each call and never stored. A merchant prints the parcels still to be picked
// up of their own company; depot staff (DR10) print any order's parcels that are not over (BO-08).

export interface LabelsPort {
  /**
   * Those of the given orders that the actor reads and, unless `companyId` is null (staff), that belong to that company, in no particular
   * order, their parcels by number.
   */
  orders(actor: Actor, companyId: string | null, ids: readonly string[]): Promise<LabelOrder[]>;
}

/** The DR10 roles. Only these drop the company filter: anything else keeps it. */
const DEPOT_ROLES: ReadonlySet<string> = new Set(["operations", "agent", "logistics", "admin"]);

export class LabelsService {
  constructor(private readonly d: { port: LabelsPort }) {}

  async labels(
    actor: Actor,
    orderIds: readonly string[],
    lang: Locale,
    parcelId?: string,
  ): Promise<Buffer> {
    // The contract's uniqueItems compares the text as sent: the same uuid in two cases is a repeat too.
    const ids = orderIds.map((id) => id.toLowerCase());
    if (new Set(ids).size !== ids.length)
      throw new ApiError("VALIDATION_FAILED", [{ name: "order_id", reason: "invalid" }]);
    const staff = DEPOT_ROLES.has(actor.role);
    const found = new Map(
      (await this.d.port.orders(actor, staff ? null : actor.accountId, ids)).map((o) => [o.id, o]),
    );
    // One unknown or foreign order refuses the whole request, and both answer alike.
    const orders = ids.map((id) => {
      const order = found.get(id);
      if (!order) throw new ApiError("NOT_FOUND");
      return order;
    });
    const parcel = parcelId?.toLowerCase();
    if (parcel && !orders.some((o) => o.parcels.some((p) => p.id === parcel)))
      throw new ApiError("NOT_FOUND");
    const model = labelsModel(orders, lang, {
      ...(staff ? { printable: (s: string) => LABEL_PRINTABLE[s as ParcelStatus] } : {}),
      ...(parcel ? { parcelId: parcel } : {}),
    });
    if (model.labels.length === 0)
      throw new ApiError("STATE_CONFLICT", [{ name: "order_id", reason: "noParcelToLabel" }]);
    return render(model);
  }
}
