"use client";

import { useTranslations } from "next-intl";
import { Button, Icon } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import type { OrderDetail } from "@/lib/data/account-orders";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { FINAL_ORDER_STATES } from "@/lib/data/states";

/** CMD-11: "Répéter cette commande" on a finished order, beside "Commander à nouveau". The Programmée offer has a slot of its own: not repeated. */
export function RepeatOrder({
  order,
  space = "customer",
  inApp = false,
  row = false,
}: {
  order: OrderDetail;
  space?: OrderSpace;
  inApp?: boolean;
  /** One line of the card of actions (C03). */
  row?: boolean;
}) {
  const t = useTranslations("recurring");
  const closed = [order.sender.name, order.recipient.name].includes(CLOSED_ACCOUNT_NAME);
  if (!FINAL_ORDER_STATES.includes(order.status) || order.service === "scheduled" || closed)
    return null;
  return (
    <Button
      as={Link}
      href={{
        pathname: `${ORDER_SPACES[space].base}/recurrentes/nouvelle`,
        query: { commande: order.code },
      }}
      variant={row ? "row" : "secondary"}
      size={inApp ? "lg" : undefined}
      fullWidth={inApp}
    >
      <Icon name="cal" />
      {t("button")}
    </Button>
  );
}
