"use client";

import { useTranslations } from "next-intl";
import { Alert } from "@fastgo/ui";
import { useLoader } from "@/components/account/use-loader";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { recurringPort } from "@/lib/data";

/** CMD-11: on the home of a space, when a day waits. An extra read: when it fails, the page stands without it. */
export function WaitingNotice({ space }: { space: OrderSpace }) {
  const t = useTranslations("recurring.home");
  const { state } = useLoader((session) => recurringPort().list(session), "recurring-waiting");
  const count =
    state.status === "ready"
      ? state.data.filter((item) => !item.stopped && item.waiting.length > 0).length
      : 0;
  if (count === 0) return null;
  return (
    <Alert tone="warning">
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <strong>{t("waiting", { count })}</strong>
        <Link href={`${ORDER_SPACES[space].base}/recurrentes`} className="font-semibold underline">
          {t("answer")}
        </Link>
      </span>
    </Alert>
  );
}
