"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  CardHeader,
  Icon,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateTime, Money } from "@/components/money";
import { OrderHero } from "@/components/order/order-hero";
import { Link } from "@/i18n/navigation";
import { ORDER_SPACES } from "@/lib/account/order-space";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { homePort, profilePort } from "@/lib/data";
import type { HomeDashboard } from "@/lib/data/ports";
import { featureAvailable } from "./feature-available";
import { InstallBanner } from "./install-banner";
import { PushInvite } from "./push-invite";
import { OrderStatusBadge } from "./order-status";
import { RequireSession } from "./require-session";
import { useLoader } from "./use-loader";
import { WaitingNotice } from "@/components/recurring/waiting-notice";
import { LoadingHero } from "./loading-shapes";

/**
 * C01 (ESP-03): the greeting, the most urgent order, the other orders in progress, the last deliveries and the amount to settle.
 * Part B (frequent recipients) is still an empty named section; part G is the install banner (FE-13), or in the installed app the notifications invitation (IP02).
 */
export function AccountHomePage() {
  const t = useTranslations("account.home");
  const [firstName, setFirstName] = useState("");
  return (
    <>
      {/* The title and the button have no data in them: they are in the server HTML, before the guard answers. */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="min-w-0 text-d2 break-words">
          {firstName ? t("greeting", { name: firstName }) : t("title")}
        </h1>
        <Button as={Link} href="/commander" size="lg" className="flex-none">
          <Icon name="plus" />
          {t("newDelivery")}
        </Button>
      </div>
      <RequireSession kind="customer">
        <AccountHomeView onName={setFirstName} />
      </RequireSession>
    </>
  );
}

function AccountHomeView({ onName }: { onName: (firstName: string) => void }) {
  const t = useTranslations("account.home");
  const { state, reload } = useLoader((session) => homePort().getDashboard(session), "home");
  const firstName = state.status === "ready" ? state.data.firstName : "";
  useEffect(() => onName(firstName), [firstName, onName]);

  return (
    <div className="flex flex-col gap-6">
      {state.status === "loading" ? (
        <LoadingHero>{t("loading")}</LoadingHero>
      ) : state.status === "error" ? (
        <Alert tone="error">
          <span className="flex flex-col items-start gap-2">
            {t("error.title")}
            <Button size="sm" variant="secondary" onClick={reload}>
              {t("error.retry")}
            </Button>
          </span>
        </Alert>
      ) : (
        <>
          <WaitingNotice space="customer" />
          <Home dashboard={state.data} />
        </>
      )}
    </div>
  );
}

type OpenOrder = HomeDashboard["inProgress"][number];

const isUrgent = (order: OpenOrder) =>
  order.deliveryFailed === true || order.status === "pickup_failed";

/** What needs an answer first, then what is on the road, then the rest; each group keeps its order. */
function byUrgency(orders: readonly OpenOrder[]): OpenOrder[] {
  const rank = (order: OpenOrder) => (isUrgent(order) ? 0 : order.status === "in_transit" ? 1 : 2);
  return [...orders].sort((a, b) => rank(a) - rank(b));
}

function Home({ dashboard }: { dashboard: HomeDashboard }) {
  const t = useTranslations("account.home");
  const orders = useTranslations("orders.list");
  const detail = useTranslations("orders.detail");
  const problem = useTranslations("tracking.problem");
  const account = useTranslations("account");
  const parcels = useTranslations("parcels");
  const o = useTranslations("offers");
  const [first, ...others] = byUrgency(dashboard.inProgress);

  return (
    <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-6">
        <section
          data-slot="inProgress"
          aria-label={t("slots.inProgress")}
          className="flex flex-col gap-4"
        >
          {first ? (
            <OrderHero
              status={first.status}
              code={first.code}
              etaUtc={first.etaUtc}
              etaFromUtc={first.etaFromUtc}
              deliveryFailed={first.deliveryFailed}
              returning={first.returning}
              parcelCount={first.parcelCount}
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-muted">
                  {t("orderLine", {
                    count: first.parcelCount,
                    service: o(`${first.service}.name`),
                  })}
                </p>
                <Button
                  as={Link}
                  href={`/compte/commandes/${first.code}`}
                  variant={isUrgent(first) || first.returning ? "secondary" : "inverse"}
                  aria-label={t("seeDetailOf", { code: first.code })}
                >
                  {t("seeDetail")}
                  <Icon name="cr" size="sm" />
                </Button>
              </div>
            </OrderHero>
          ) : (
            <Card className="text-muted">{t("noneInProgress")}</Card>
          )}
          {others.length > 0 ? (
            <Card flush>
              <CardHeader>
                <h2 className="text-h4">{t("slots.inProgress")}</h2>
              </CardHeader>
              <ul className="divide-y divide-line">
                {others.map((order) => (
                  <li key={order.code}>
                    <Link
                      href={`/compte/commandes/${order.code}`}
                      className="flex items-center justify-between gap-3 px-5 py-3 text-sm text-ink no-underline hover:bg-fill"
                    >
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="font-semibold break-words">
                          <bdi>
                            {order.recipientName === CLOSED_ACCOUNT_NAME
                              ? account("closedName")
                              : order.recipientName}
                          </bdi>
                        </span>
                        <Ltr mono className="self-start text-xs text-muted">
                          {order.code}
                        </Ltr>
                      </span>
                      <span className="flex flex-none flex-col items-end gap-1">
                        {order.deliveryFailed ? (
                          <Badge tone="warning" icon="warn">
                            {parcels("status.delivery_failed")}
                          </Badge>
                        ) : (
                          <OrderStatusBadge status={order.status} returning={order.returning} />
                        )}
                        <Money millimes={order.totalMillimes} />
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Card>
          ) : null}
        </section>

        <section
          data-slot="lastDeliveries"
          aria-labelledby="last-title"
          className="flex flex-col gap-3"
        >
          <div className="flex items-center justify-between gap-3">
            <h2 id="last-title" className="text-h4">
              {t("slots.lastDeliveries")}
            </h2>
            <Link href="/compte/commandes" className="text-sm font-semibold text-orange-dark">
              {t("seeAll")}
            </Link>
          </div>
          {dashboard.lastDeliveries.length === 0 ? (
            <p className="text-muted">{t("noneDelivered")}</p>
          ) : (
            <Table label={t("slots.lastDeliveries")} caption={t("slots.lastDeliveries")} stacked>
              <THead>
                <Tr>
                  <Th>{orders("columns.code")}</Th>
                  <Th>{orders("columns.recipient")}</Th>
                  <Th>{orders("columns.status")}</Th>
                  <Th>{orders("columns.date")}</Th>
                  <Th alignEnd>{orders("columns.price")}</Th>
                </Tr>
              </THead>
              <TBody>
                {dashboard.lastDeliveries.map((row) => (
                  <Tr key={row.code}>
                    <Td label={orders("columns.code")}>
                      <Link href={`/compte/commandes/${row.code}`} className="font-semibold">
                        <Ltr mono>{row.code}</Ltr>
                      </Link>
                    </Td>
                    <Td label={orders("columns.recipient")}>
                      {row.recipientName === CLOSED_ACCOUNT_NAME
                        ? account("closedName")
                        : row.recipientName}
                    </Td>
                    <Td label={orders("columns.status")}>
                      <OrderStatusBadge status={row.status} />
                    </Td>
                    <Td label={orders("columns.date")}>
                      <DateTime value={row.createdAt} style="date" />
                    </Td>
                    <Td alignEnd label={orders("columns.price")}>
                      <Money millimes={row.totalMillimes} />
                    </Td>
                  </Tr>
                ))}
              </TBody>
            </Table>
          )}
        </section>
      </div>

      <div className="flex flex-col gap-4">
        <Card
          as="section"
          data-slot="toSettle"
          aria-labelledby="settle-title"
          className="flex flex-col gap-1"
        >
          <h2 id="settle-title" className="text-h4">
            {t("slots.toSettle")}
          </h2>
          <p className="font-display text-2xl font-bold">
            <Money millimes={dashboard.amountDueMillimes} />
          </p>
          <p className="text-sm text-muted">
            {dashboard.amountDueMillimes > 0 ? t("owed") : t("settled")}
          </p>
          <Link
            href={ORDER_SPACES.customer.invoices}
            className="self-start text-sm font-semibold text-orange-dark underline"
          >
            {t("seeInvoices")}
          </Link>
        </Card>
        {featureAvailable(profilePort(), "claims") ? (
          <Card className="flex flex-col items-start gap-1">
            <h2 className="text-h4">{problem("title")}</h2>
            <Link
              href={`${ORDER_SPACES.customer.claims}/nouvelle`}
              className="text-sm font-semibold text-orange-dark underline"
            >
              {detail("report")}
            </Link>
          </Card>
        ) : null}
        <section data-slot="frequentRecipients" aria-label={t("slots.frequentRecipients")} />
        <InstallBanner />
        <PushInvite />
      </div>
    </div>
  );
}
