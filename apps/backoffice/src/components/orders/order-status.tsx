import { useTranslations } from "next-intl";
import { Badge, Ltr, type BadgeTone } from "@fastgo/ui";
import { splitMinutes } from "@/lib/dashboard";
import { lateMinutes, type OrderStatus } from "@/lib/order-filters";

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

/** SUI-01 GH-272 (mockup A02): "En retard −8 min" beside the status of an open order past its promised time. Nothing otherwise. */
export function LateMarker({
  order,
  now,
}: {
  order: { eta_at: string | null; status: OrderStatus };
  now: Date;
}) {
  const t = useTranslations("backoffice.orders.list");
  const minutes = lateMinutes(order, now);
  if (minutes === null) return null;
  const { hours, minutes: rest } = splitMinutes(minutes);
  return (
    <Badge tone="danger">
      {t.rich("lateBy", {
        hours,
        minutes: rest,
        mm: String(rest).padStart(2, "0"),
        n: (chunks) => <Ltr>{chunks}</Ltr>,
      })}
    </Badge>
  );
}
