import { useTranslations } from "next-intl";
import { Badge, type BadgeTone } from "@fastgo/ui";
import type { OrderStatus } from "@/lib/order-filters";

const TONE: Record<OrderStatus, BadgeTone> = {
  received: "neutral",
  confirmed: "info",
  assigned: "info",
  pickup_failed: "danger",
  picked_up: "info",
  in_transit: "orange",
  delivered: "success",
  partially_delivered: "warning",
  returned: "warning",
  lost: "danger",
  canceled: "neutral",
};

/** The state of an order, with the catalog's label (the same words as the client space). */
export function OrderStatusBadge({ status }: { status: OrderStatus }) {
  const t = useTranslations("orders.status");
  return <Badge tone={TONE[status]}>{t(status)}</Badge>;
}
