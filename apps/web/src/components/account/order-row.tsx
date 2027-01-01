"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { cn, Icon, type BadgeTone } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import type { OrderRow as Order } from "@/lib/data/orders-page";
import { ORDER_STATUS_LOOK } from "./order-status";

const TONES: Record<BadgeTone, string> = {
  success: "bg-success-light text-success",
  warning: "bg-warning-light text-warning",
  info: "bg-info-light text-info-dark",
  danger: "bg-danger-light text-danger",
  neutral: "bg-neutral-light text-ink",
  orange: "bg-orange-light text-orange-dark",
};

/** AC12: an order as one row that is a link, on the website's phone width (L2) and in the Android app. */
export function OrderRow({
  row,
  href,
  beside,
  end,
  children,
}: {
  row: Order;
  href: string;
  /** The status, on the line of the name: the lines under it have the whole width. */
  beside?: ReactNode;
  /** The status, in a column of its own beside all the lines. */
  end?: ReactNode;
  /** Under the name of the recipient. */
  children: ReactNode;
}) {
  const account = useTranslations("account");
  const look = ORDER_STATUS_LOOK[row.status];
  return (
    <li>
      <Link href={href} className="flex min-h-18 items-center gap-3 px-4 py-3">
        <span
          aria-hidden="true"
          className={cn(
            "flex size-10 flex-none items-center justify-center rounded-full",
            TONES[look.tone],
          )}
        >
          <Icon name={look.icon} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-start justify-between gap-3">
            <bdi className="min-w-0 font-medium wrap-anywhere">
              {row.recipientName === CLOSED_ACCOUNT_NAME
                ? account("closedName")
                : row.recipientName}
            </bdi>
            {beside}
          </span>
          {children}
        </span>
        {end}
      </Link>
    </li>
  );
}
