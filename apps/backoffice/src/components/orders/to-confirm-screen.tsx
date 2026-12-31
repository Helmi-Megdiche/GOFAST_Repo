"use client";

import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { Button, Card, Ltr, PageHeader, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canConfirm } from "@/lib/order-actions";
import { fetchOrders, type Order } from "@/lib/orders";
import { DateTime, Money, Name } from "../format";
import { ConfirmDialog, OutcomeNotice, useRole, type Outcome } from "./order-actions";
import { ForbiddenPage, Loading, ReadError } from "./read-states";
import { useRead } from "./use-read";

/**
 * A05 (BO-03, DR05): the orders in `received`, in the order the API pages them, each with Confirm and a link to the detail. The pages
 * already seen are kept here (a stack of cursors), not in the address: there is no filter to share. The R210 "waiting too long" alert
 * has no setting yet and is not drawn.
 */
export function ToConfirmScreen() {
  const t = useTranslations("backoffice.orders.toConfirm");
  const list = useTranslations("backoffice.orders.list");
  const nav = useTranslations("backoffice.nav.items");
  const role = useRole();
  const [cursors, setCursors] = useState<string[]>([]);
  const [target, setTarget] = useState<Order | null>(null);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [sending, setSending] = useState(false);
  const onBusy = useCallback((busy: boolean) => setSending(busy), []);
  const cursor = cursors.at(-1);
  const { answer, reload } = useRead(
    (client) => fetchOrders(client, { status: ["received"], ...(cursor ? { cursor } : {}) }),
    cursors.join(">"),
    ["order.status", "parcel.status"],
  );
  const acted = (next: Outcome) => {
    setOutcome(next);
    reload();
  };
  // A refused page (stale cursor) goes back to the first page; any other failure retries as it is.
  const retry = () =>
    answer?.status === "rejected" && cursors.length > 0 ? setCursors([]) : reload();

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={nav("aConfirmer")} />
      {outcome ? <OutcomeNotice outcome={outcome} /> : null}
      <p className="mb-3 text-sm text-muted">{t("order")}</p>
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
                  <Th>{list("columns.created")}</Th>
                  <Th alignEnd>{list("columns.total")}</Th>
                  <Th>{t("actions")}</Th>
                </Tr>
              </THead>
              <TBody>
                {answer.items.map((order) => (
                  <Tr key={order.id}>
                    <Td label={list("columns.code")}>
                      <Ltr mono>{order.tracking_number}</Ltr>
                    </Td>
                    <Td label={list("columns.sender")}>
                      <Name>{order.sender.name ?? "–"}</Name>
                    </Td>
                    <Td label={list("columns.route")}>
                      {list("route", {
                        from: order.departure.zone_name,
                        to: order.arrival.zone_name,
                      })}
                    </Td>
                    <Td label={list("columns.created")}>
                      <DateTime value={order.created_at} />
                    </Td>
                    <Td alignEnd label={list("columns.total")}>
                      <Money millimes={order.total_millimes} />
                    </Td>
                    <Td label={t("actions")}>
                      <span className="flex flex-wrap gap-2">
                        {role && canConfirm(role, order.status) ? (
                          <Button
                            size="sm"
                            disabled={sending}
                            onClick={() => setTarget(order)}
                            aria-label={t("confirmLabel", { code: order.tracking_number })}
                          >
                            {/* the visible word is the label: the code is in the accessible name */}
                            {t("confirmShort")}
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
      {target ? (
        <ConfirmDialog
          order={target}
          open
          onClose={() => setTarget(null)}
          onOutcome={acted}
          onBusy={onBusy}
        />
      ) : null}
    </>
  );
}
