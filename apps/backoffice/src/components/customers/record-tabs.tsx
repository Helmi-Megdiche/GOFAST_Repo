"use client";

import { useTranslations } from "next-intl";
import { formatPhone } from "@fastgo/domain";
import { Badge, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import type { CustomerRecord } from "@/lib/customers";
import { fetchOrders, type Order, type OrdersAnswer } from "@/lib/orders";
import { DateTime, Money, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { LINK } from "../merchants/shared";
import { OrderStatusBadge } from "../orders/order-status";
import { LateMarker } from "../orders/orders-screen";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { FormerMembers, type FormerMemberSteps } from "./former-members";
import { OfferConsent } from "./offer-consent";

/** The orders of one customer (DR03), newest first. */
export function CustomerOrders({ id }: { id: string }) {
  const t = useTranslations("backoffice.client.orders");
  const retry = useTranslations("backoffice.client");
  const { answer, reload } = useRead(
    (client) => fetchOrders(client, { customer_record_id: id }),
    `orders of ${id}`,
    ["order.status", "parcel.status"],
  );
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={retry("retry")} onRetry={reload} />;
  return (
    <Card flush className="flex flex-col">
      <OrderList id={id} answer={answer} />
    </Card>
  );
}

function OrderList({
  id,
  answer,
}: {
  id: string;
  answer: Extract<OrdersAnswer, { status: "ok" }>;
}) {
  const t = useTranslations("backoffice.client.orders");
  const closed = useTranslations("account");
  const paged = usePagedList<Order>(answer, (client, cursor) =>
    fetchOrders(client, { customer_record_id: id, cursor }),
  );
  const now = new Date();
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              <Th>{t("number")}</Th>
              <Th>{t("recipient")}</Th>
              <Th>{t("status")}</Th>
              <Th>{t("date")}</Th>
              <Th alignEnd>{t("price")}</Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((order) => (
              <Tr key={order.id} data-order={order.id}>
                <Td label={t("number")}>
                  <Link href={`/commandes/${order.id}`} className={LINK}>
                    <Ltr mono>{order.tracking_number}</Ltr>
                  </Link>
                </Td>
                <Td label={t("recipient")}>
                  <Name>{order.recipient.name ?? closed("closedName")}</Name>
                </Td>
                <Td label={t("status")}>
                  <span className="flex flex-col items-start gap-1">
                    <OrderStatusBadge status={order.status} />
                    <LateMarker order={order} now={now} />
                  </span>
                </Td>
                <Td label={t("date")}>
                  <DateTime value={order.created_at} />
                </Td>
                <Td alignEnd label={t("price")} className="whitespace-nowrap">
                  <Money millimes={order.total_millimes} />
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}

function Phone({ value }: { value: string }) {
  return (
    <a href={`tel:${value}`} className={`self-start ${LINK}`}>
      <Ltr>{formatPhone(value) || value}</Ltr>
    </a>
  );
}

/** The saved addresses and, for a company, its people. */
export function CustomerPlaces({
  record,
  ...steps
}: { record: CustomerRecord } & FormerMemberSteps) {
  const t = useTranslations("backoffice.client");
  const roles = useTranslations("team.roles");
  return (
    <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-2">
      <Card as="section" aria-labelledby="addresses-title" className="flex min-w-0 flex-col gap-3">
        <h2 id="addresses-title" className="text-h4">
          {t("addresses")}
        </h2>
        {record.addresses.length === 0 ? (
          <p className="text-muted">{t("noAddresses")}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line">
            {record.addresses.map((address) => (
              <li key={address.id} className="flex flex-col gap-0.5 py-3 break-words">
                <span className="flex flex-wrap items-center gap-2 font-semibold">
                  <Name>{address.label}</Name>
                  {address.is_pickup_point ? <Badge tone="info">{t("pickup")}</Badge> : null}
                </span>
                <span className="text-sm">
                  <Name>{address.text}</Name>
                </span>
                <span className="text-sm text-muted">
                  <Name>{address.landmark}</Name>
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {record.kind === "merchant" ? (
        <div className="flex min-w-0 flex-col gap-4">
          <Card as="section" aria-labelledby="users-title" className="flex min-w-0 flex-col gap-3">
            <h2 id="users-title" className="text-h4">
              {t("users")}
            </h2>
            {record.contacts.length === 0 ? (
              <p className="text-muted">{t("noUsers")}</p>
            ) : (
              <ul className="flex flex-col divide-y divide-line">
                {record.contacts.map((person) => (
                  <li key={person.account_id} className="flex flex-col gap-0.5 py-3 break-words">
                    <span className="flex flex-wrap items-center gap-2 font-semibold">
                      <Name>{person.name ?? "–"}</Name>
                      <Badge>{roles(person.role)}</Badge>
                    </span>
                    {person.phone ? <Phone value={person.phone} /> : null}
                    {person.email ? (
                      <span className="self-start text-sm break-all text-muted">
                        <Ltr>{person.email}</Ltr>
                      </span>
                    ) : null}
                    <OfferConsent offers={person.offers} />
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <FormerMembers record={record} {...steps} />
        </div>
      ) : null}
    </div>
  );
}
