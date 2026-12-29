import { useTranslations } from "next-intl";
import { Button } from "@fastgo/ui";
import type { BackofficeRole } from "@fastgo/domain";
import { Link } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { sameId } from "@/lib/live";
import { dispatchHref, primaryAction } from "@/lib/order-primary";
import type { OrderDetail } from "@/lib/orders";
import { fetchParcel, type ParcelDetail } from "@/lib/parcels";
import { useRead } from "./use-read";

async function readAll(client: ApiClient, ids: string[]) {
  const answers = await Promise.all(ids.map((id) => fetchParcel(client, id)));
  const parcels: ParcelDetail[] = [];
  for (const answer of answers) {
    // A 401 sends to sign-in. Any other failure is an answer too, "not known": `useRead` would keep the last good one on a live re-read.
    if (answer.status === "unauthorized") return { status: answer.status };
    if (answer.status !== "ok") return { status: "ok" as const, parcels: null };
    parcels.push(answer.parcel);
  }
  return { status: "ok" as const, parcels };
}

/**
 * BO10, R501, R503: "Affecter" for a delivery, once the parcel reads say one can leave. The page does not wait for them: the button's place
 * is held until they answer, so nothing moves when it comes. A read that fails offers nothing.
 */
export function AssignByParcels({
  order,
  role,
  ids,
}: {
  order: OrderDetail;
  role: BackofficeRole;
  ids: string[];
}) {
  const t = useTranslations("backoffice.orders.actions");
  const { answer } = useRead(
    (client) => readAll(client, ids),
    // A parcel that changed state or had a new try is read again, also without the live channel.
    order.parcels.map((p) => `${p.id}:${p.status}:${p.attempts}`).join(),
    ["parcel.status", "mission.status"],
    (_name, data) => sameId(data.order_id, order.id),
  );
  const action = answer?.status === "ok" ? primaryAction(order, role, answer.parcels) : null;
  if (answer === null)
    return (
      <span aria-hidden="true" className="invisible">
        <Button size="sm" disabled>
          {t("assign")}
        </Button>
      </span>
    );
  if (action?.kind !== "assign") return null;
  return (
    <Button as={Link} size="sm" href={dispatchHref(order, action.leg)}>
      {t("assign")}
    </Button>
  );
}
