"use client";

import { useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Card, Ltr, PageHeader, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canReschedule, fetchFailedPickups, incidentTab, type IncidentTab } from "@/lib/incidents";
import { canCancel } from "@/lib/order-actions";
import { fetchOrders, type Order } from "@/lib/orders";
import { DateTime } from "../format";
import {
  CancelDialog,
  OutcomeNotice,
  RescheduleDialog,
  useRole,
  type Outcome,
} from "../orders/order-actions";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { DeliveriesTab } from "./deliveries-tab";
import { PickupFeesCard, PickupFeeNotice, type FeeOutcome } from "./pickup-fees-card";

/**
 * A09 (BO-08, BO-09, DR09 to DR11): two tabs, in the address (`?tab=`): the failed pickups (the travel fees to decide, R505, then a new
 * window or Cancel) and the failed
 * deliveries (a new try or a return, `DeliveriesTab`).
 */
export function IncidentsScreen() {
  const tab = incidentTab(useSearchParams());
  const tabs = <IncidentTabs tab={tab} />;
  return tab === "deliveries" ? <DeliveriesTab tabs={tabs} /> : <PickupsTab tabs={tabs} />;
}

/** The two tabs as links: the address is the source of truth, the active one carries `aria-current`. */
function IncidentTabs({ tab }: { tab: IncidentTab }) {
  const t = useTranslations("backoffice.incidents.tabs");
  return (
    <nav aria-label={t("label")} className="mb-3 flex gap-2">
      {(["pickups", "deliveries"] as const).map((name) => (
        <Link
          key={name}
          href={{ pathname: "/incidents", query: { tab: name } }}
          aria-current={tab === name ? "page" : undefined}
          className={`inline-flex h-9 items-center rounded-lg border px-3 text-sm font-semibold ${
            tab === name
              ? "border-orange-dark bg-orange-light text-orange-dark"
              : "border-line text-ink"
          }`}
        >
          {t(name)}
        </Link>
      ))}
    </nav>
  );
}

/** The failed pickups, each with its next step: a new window or Cancel. The pages already seen are kept here (a stack of cursors). */
function PickupsTab({ tabs }: { tabs: ReactNode }) {
  const t = useTranslations("backoffice.incidents.pickups");
  const list = useTranslations("backoffice.orders.list");
  const nav = useTranslations("backoffice.nav.items");
  const role = useRole();
  const tab = "pickups";
  const [cursors, setCursors] = useState<string[]>([]);
  const [reschedule, setReschedule] = useState<Order | null>(null);
  const [cancel, setCancel] = useState<Order | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    (client) => fetchOrders(client, { status: ["pickup_failed"], ...(cursor ? { cursor } : {}) }),
    `${tab}:${cursors.join(">")}`,
    ["parcel.status", "mission.status"],
  );
  const [feeCursors, setFeeCursors] = useState<string[]>([]);
  const [feeOutcome, setFeeOutcome] = useState<FeeOutcome | null>(null);
  const fees = useRead(
    (client) => fetchFailedPickups(client, feeCursors.at(-1)),
    `fees:${feeCursors.join(">")}`,
    ["parcel.status", "mission.status"],
  );
  // An action on one list can change the other (a cancel waives fees): both are read again.
  const acted = (next: Outcome) => {
    setFeeOutcome(null);
    setOutcome(next);
    reload();
    fees.reload();
  };
  const decided = (next: FeeOutcome) => {
    setOutcome(null);
    setFeeOutcome(next);
    reload();
    fees.reload();
  };
  const retry = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();

  if (answer?.status === "forbidden" || fees.answer?.status === "forbidden")
    return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={nav("incidents")} />
      {tabs}
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
      {feeOutcome ? <PickupFeeNotice outcome={feeOutcome} /> : null}
      <PickupFeesCard
        answer={fees.answer}
        cursors={feeCursors}
        setCursors={setFeeCursors}
        reload={fees.reload}
        onDecided={decided}
      />
      <p className="mb-3 text-sm text-muted">{t("intro")}</p>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={list("retry")} onRetry={retry} />
      ) : (
        <Card flush className="flex flex-col">
          {answer.items.length === 0 ? (
            <p className="p-5 text-muted">{t("empty")}</p>
          ) : (
            <Table label={t("caption")} caption={t("caption")} stacked>
              <THead>
                <Tr>
                  <Th>{list("columns.code")}</Th>
                  <Th>{list("columns.sender")}</Th>
                  <Th>{list("columns.route")}</Th>
                  <Th>{t("window")}</Th>
                  <Th>{t("actions")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((order) => (
                  <Tr key={order.id}>
                    <Td label={list("columns.code")}>
                      <Ltr mono>{order.tracking_number}</Ltr>
                    </Td>
                    <Td label={list("columns.sender")}>{order.sender.name ?? "–"}</Td>
                    <Td label={list("columns.route")}>
                      {list("route", {
                        from: order.departure.zone_name,
                        to: order.arrival.zone_name,
                      })}
                    </Td>
                    <Td label={t("window")}>
                      {t.rich("windowRange", {
                        start: () => <DateTime value={order.pickup_slot.start_at} />,
                        end: () => <DateTime value={order.pickup_slot.end_at} style="time" />,
                      })}
                    </Td>
                    <Td label={t("actions")}>
                      <span className="flex flex-wrap gap-2">
                        {role && canReschedule(role, order.status) ? (
                          <Button
                            size="sm"
                            onClick={() => setReschedule(order)}
                            aria-label={t("rescheduleLabel", { code: order.tracking_number })}
                          >
                            {t("rescheduleShort")}
                          </Button>
                        ) : null}
                        {role && canCancel(role, order.status, order.cancel_option.option) ? (
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => setCancel(order)}
                            aria-label={t("cancelLabel", { code: order.tracking_number })}
                          >
                            {t("cancelShort")}
                          </Button>
                        ) : null}
                        <Link
                          href={`/commandes/${order.id}`}
                          aria-label={t("openLabel", { code: order.tracking_number })}
                          className="inline-flex h-9 items-center px-2 text-xs font-semibold text-orange-dark underline"
                        >
                          {t("open")}
                        </Link>
                      </span>
                    </Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          )}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3">
            <p className="text-sm text-muted">
              {list("summary", { count: answer.items.length, page: cursors.length + 1 })}
            </p>
            <nav aria-label={list("pagination")} className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={cursors.length === 0}
                onClick={() => setCursors((c) => c.slice(0, -1))}
              >
                {list("previous")}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={answer.nextCursor === null}
                onClick={() => answer.nextCursor && setCursors((c) => [...c, answer.nextCursor!])}
              >
                {list("next")}
              </Button>
            </nav>
          </div>
        </Card>
      )}
      {reschedule ? (
        <RescheduleDialog
          order={reschedule}
          open
          onClose={() => setReschedule(null)}
          onOutcome={acted}
        />
      ) : null}
      {cancel ? (
        <CancelDialog order={cancel} open onClose={() => setCancel(null)} onOutcome={acted} />
      ) : null}
    </>
  );
}
