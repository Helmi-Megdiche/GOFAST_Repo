import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { OrderStatus } from "@/lib/data/states";

export const ORDER_STATUS_LOOK: Record<
  OrderStatus,
  { tone: BadgeTone; icon: "clock" | "truck" | "check" | "x" | "warn" }
> = {
  received: { tone: "warning", icon: "clock" },
  confirmed: { tone: "warning", icon: "clock" },
  assigned: { tone: "warning", icon: "clock" },
  pickup_failed: { tone: "danger", icon: "warn" },
  picked_up: { tone: "info", icon: "truck" },
  in_transit: { tone: "info", icon: "truck" },
  delivered: { tone: "success", icon: "check" },
  partially_delivered: { tone: "warning", icon: "check" },
  returned: { tone: "danger", icon: "x" },
  lost: { tone: "danger", icon: "warn" },
  canceled: { tone: "neutral", icon: "x" },
};

/**
 * The state of an order as a badge, with the cahier's name for it (`orders.status.*`). R501: `returning` is the number of parcels on
 * their way back when nothing is left to deliver; the order is still `in_transit` then, but not towards the recipient.
 */
export function OrderStatusBadge({
  status,
  returning = 0,
  failed = false,
}: {
  status: OrderStatus;
  returning?: number;
  /** SUI-02: a parcel whose delivery failed says so, not the state under way. */
  failed?: boolean;
}) {
  const t = useTranslations("orders.status");
  const parcels = useTranslations("parcels.status");
  if (failed)
    return (
      <Badge tone="warning" icon="warn">
        {parcels("delivery_failed")}
      </Badge>
    );
  if (returning > 0) return <Badge>{parcels("returning")}</Badge>;
  return (
    <Badge tone={ORDER_STATUS_LOOK[status].tone} icon={ORDER_STATUS_LOOK[status].icon}>
      {t(status)}
    </Badge>
  );
}
