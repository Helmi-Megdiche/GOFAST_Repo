"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Card, Ltr, PageHeader, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canReschedule, incidentTab } from "@/lib/incidents";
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

/**
 * A09 (BO-08, BO-09, DR09 to DR11), short version (26c-5): the failed pickups, each with its next step: a new window or Cancel. The pages
 * already seen are kept here (a stack of cursors). The tab comes from the address.
 * TODO(#26 plan 26c-5): the "Remises ratées" tab (failed deliveries, retry or return) waits for its read route, which is not in the contract.
 */
export function IncidentsScreen() {
  const t = useTranslations("backoffice.incidents.pickups");
  const list = useTranslations("backoffice.orders.list");
  const nav = useTranslations("backoffice.nav.items");
  const role = useRole();
  // Only one tab exists today; the address is read so a second one can be added without changing the links.
  const tab = incidentTab(useSearchParams());
  const [cursors, setCursors] = useState<string[]>([]);
  const [reschedule, setReschedule] = useState<Order | null>(null);
  const [cancel, setCancel] = useState<Order | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    (client) => fetchOrders(client, { status: ["pickup_failed"], ...(cursor ? { cursor } : {}) }),
    `${tab}:${cursors.join(">")}`,
  );
  const acted = (next: Outcome) => {
    setOutcome(next);
    reload();
  };
  const retry = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={nav("incidents")} />
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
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
                        {role && canCancel(role, order.cancel_option.option) ? (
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
