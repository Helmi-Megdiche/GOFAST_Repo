import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Badge, STATUS_HERO_TITLE, StatusBar, StatusHero } from "@fastgo/ui";
import { OrderStatusBadge } from "@/components/account/order-status";
import { ArrivalTime } from "@/components/arrival-time";
import { EndedSummary } from "@/components/ended-summary";
import type { EndedOrder } from "@/lib/order/ended";
import type { OrderStatus } from "@/lib/data/states";
import { orderProgress } from "@/lib/order/progress";

type Props = {
  status: OrderStatus;
  parcelCount: number;
  /** How an order that is over ended. A list of running orders has none to give. */
  ended?: Omit<EndedOrder, "status">;
  code: ReactNode;
  /** Null or absent: the sentence of the status answers, and no time is shown. */
  etaUtc?: string | null;
  /** The start of the window that `etaUtc` ends, when it is one. */
  etaFromUtc?: string | null;
  /** R503: a parcel could not be handed over and waits for a decision. */
  deliveryFailed?: boolean;
  /** R501: how many parcels go back to the sender, once nothing is left to deliver. */
  returning?: number;
  /** What the page adds: a line, a button. */
  children?: ReactNode;
};

/** H3, H4: the answer first, for the person who sent the order: when it arrives, what went wrong, or how it ended. */
export function OrderHero({
  status,
  parcelCount,
  ended,
  code,
  etaUtc,
  etaFromUtc,
  deliveryFailed,
  returning,
  children,
}: Props) {
  const o = useTranslations("orders");
  const account = useTranslations("account.home");
  const parcels = useTranslations("parcels");

  if (deliveryFailed || status === "pickup_failed") {
    return (
      <StatusHero
        tone="warning"
        code={code}
        label={
          <Badge tone="warning" icon="warn">
            {deliveryFailed ? parcels("status.delivery_failed") : o("status.pickup_failed")}
          </Badge>
        }
        title={
          <h2 className={STATUS_HERO_TITLE}>
            {deliveryFailed
              ? o("client.delivery_failed", { count: parcelCount })
              : o("client.pickup_failed")}
          </h2>
        }
      >
        {children}
      </StatusHero>
    );
  }

  const progress = orderProgress(status);
  if (returning && progress) {
    return (
      <StatusHero
        tone="quiet"
        code={code}
        label={<OrderStatusBadge status={status} returning={returning} />}
        title={<h2 className={STATUS_HERO_TITLE}>{o("client.returning", { count: returning })}</h2>}
      >
        {children}
      </StatusHero>
    );
  }
  if (!progress) {
    return (
      <StatusHero
        tone={status === "delivered" ? "success" : "quiet"}
        code={code}
        label={<OrderStatusBadge status={status} />}
        title={ended ? <EndedSummary as="h2" order={{ status, ...ended }} /> : null}
      >
        {children}
      </StatusHero>
    );
  }

  const sentence =
    status === "picked_up" ? o("client.picked_up", { count: parcelCount }) : o(`client.${status}`);
  return (
    <StatusHero
      tone="way"
      code={code}
      label={etaUtc ? account("eta") : o(`status.${status}`)}
      title={
        <h2 className={STATUS_HERO_TITLE}>
          {etaUtc ? <ArrivalTime value={etaUtc} from={etaFromUtc} /> : sentence}
        </h2>
      }
    >
      {etaUtc ? <p className="text-sm">{sentence}</p> : null}
      {children}
      <StatusBar
        percent={progress.percent}
        steps={progress.steps.map((step) => ({ ...step, label: o(`status.${step.key}`) }))}
      />
    </StatusHero>
  );
}
