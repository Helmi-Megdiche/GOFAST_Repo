"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Card } from "@fastgo/ui";
import { fetchQueue, type QueueCounts } from "@/lib/claims";
import { CUSTOMER_CLAIM_VIEWS, type CustomerClaimView } from "@/lib/customers";
import { QueueTable } from "../claims/queue-table";
import { ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** A11 "Réclamations" (DR21): the claims of one customer, in the view of the address. */
export function CustomerClaims({
  id,
  view,
  onView,
  onOpenCount,
}: {
  id: string;
  view: CustomerClaimView;
  onView: (view: CustomerClaimView) => void;
  /** The open claims, as each read counts them: the tab shows the number. */
  onOpenCount: (count: number) => void;
}) {
  const t = useTranslations("backoffice.claims");
  const client = useTranslations("backoffice.client");
  const query = { view, customer_record_id: id };
  const { answer, reload } = useRead((api) => fetchQueue(api, query), `claims of ${id} ${view}`);
  // The chips keep their counts while another view is read.
  const [counts, setCounts] = useState<QueueCounts | null>(null);
  if (answer?.status === "ok" && answer.counts !== counts) setCounts(answer.counts);
  const open = answer?.status === "ok" ? answer.counts.open : null;
  useEffect(() => {
    if (open !== null) onOpenCount(open);
  }, [open, onOpenCount]);
  return (
    <>
      <ViewChips
        label={t("viewsLabel")}
        views={CUSTOMER_CLAIM_VIEWS}
        current={view}
        text={(v) =>
          v === "archived" || !counts
            ? t(`views.${v}`)
            : t("viewCount", { view: t(`views.${v}`), count: String(counts[v]) })
        }
        onPick={onView}
      />
      <Card flush className="flex min-w-0 flex-col">
        {answer === null ? (
          <div className="p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={t("error")} retry={client("retry")} onRetry={reload} />
          </div>
        ) : (
          <QueueTable answer={answer} query={query} openedOn={client("claims.openedOn")} />
        )}
      </Card>
    </>
  );
}
