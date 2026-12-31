import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, useParams } from "react-router";
import { useLocale, useTranslations } from "use-intl";
import type { Locale } from "@fastgo/i18n";
import { Alert, Avatar, Button, Card, cn, Icon, Ltr } from "@fastgo/ui";
import { featureAvailable } from "@/components/account/feature-available";
import {
  OrderTimeline,
  OrderUnavailable,
  ParcelCard,
  PriceCard,
  RouteCard,
  useOrderDetail,
  useOrderDriver,
} from "@/components/account/order-detail";
import { OrderStatusBadge } from "@/components/account/order-status";
import { ApiFileButton } from "@/components/api-file";
import { SenderCashReceipt } from "@/components/cash-receipt";
import { CallDriver } from "@/components/call/call-driver";
import { OrderChatCard } from "@/components/chat/order-chat-card";
import { DriverBlock } from "@/components/map/driver-block";
import { ArrivalTime } from "@/components/arrival-time";
import { DateTime } from "@/components/money";
import { CancelPlacedOrder, CanceledNotice } from "@/components/order/cancel-placed-order";
import { OrderAgain } from "@/components/order/order-again";
import { OrderRatingCard } from "@/components/rating/order-rating-card";
import { RepeatOrder } from "@/components/recurring/repeat-order";
import { Link } from "@/i18n/navigation";
import { profilePort } from "@/lib/data";
import type { OrderDetail } from "@/lib/data/account-orders";
import type { DeliveryDriverView } from "@/lib/data/delivery-driver";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { parcelSummary } from "@/lib/data/order-summary";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { returningCount } from "@/lib/order/progress";
import { ScreenHeader, UNDER_CLOCK } from "~/components/screen-header";
import { backStepWhenDirect } from "~/lib/back";

export const ORDERS_PATH = "/compte/commandes";
const CLAIM_PATH = "/compte/reclamations/nouvelle";
const INVOICES_PATH = "/compte/factures";

export const APP_SCREEN = cn(
  "mx-auto flex min-h-dvh w-full max-w-xl flex-col pt-[var(--inset-top)]",
  UNDER_CLOCK,
);

/** AC13 while the order runs, AC14 once it is over: the website's pieces (C03) in the app's order. */
export function OrderDetailScreen() {
  const { code = "" } = useParams();
  return <Detail key={code} code={code} />;
}

function Detail({ code }: { code: string }) {
  const t = useTranslations("orders.detail");
  const app = useTranslations("clientApp.orders");
  const status = useTranslations("orders.status");
  const words = useTranslations();
  const locale = useLocale();
  const navigate = useNavigate();
  useEffect(
    () => backStepWhenDirect(() => void navigate(`/${locale}${ORDERS_PATH}`, { replace: true })),
    [locale, navigate],
  );
  const { state, reload, refresh } = useOrderDetail(code);
  const order = state.status === "ready" && state.data.status === "found" ? state.data.order : null;
  // SUI-06: a delivery that ended is read again quietly, as on C03.
  const driver = useOrderDriver(order, refresh);
  const [mapDrawn, setMapDrawn] = useState(false);
  const map = mapDrawn && driver?.state === "onTheWay";
  const over = order !== null && FINAL_ORDER_STATES.includes(order.status);
  const title = !over
    ? t("title")
    : order.status === "delivered"
      ? app("over")
      : status(order.status);

  return (
    <div className={cn(APP_SCREEN, over ? "bg-page" : "bg-surface")} data-app-orders="">
      <ScreenHeader title={title} overlay={map} />
      {driver ? (
        <div data-app-map={map ? "" : undefined} className={map ? undefined : "px-4"}>
          <DriverBlock driver={driver} onMap={setMapDrawn} />
        </div>
      ) : null}
      <main
        id="main"
        className="flex flex-1 flex-col gap-4 px-4 pt-4 pb-[calc(1rem+var(--inset-bottom))]"
      >
        {state.status !== "ready" || state.data.status === "notFound" ? (
          <OrderUnavailable
            state={state}
            reload={reload}
            base={ORDERS_PATH}
            back={words("orders.detail.back")}
          />
        ) : over ? (
          <Finished order={state.data.order} onChanged={reload} />
        ) : (
          <Running order={state.data.order} driver={driver} onChanged={reload} />
        )}
      </main>
    </div>
  );
}

type Props = { order: OrderDetail; onChanged: () => void };

function Running({ order, driver, onChanged }: Props & { driver: DeliveryDriverView | null }) {
  const t = useTranslations("orders.detail");
  const chat = useRef<(() => void) | null>(null);
  const [chatShown, setChatShown] = useState(false);
  const returning = returningCount(order.parcels.map((parcel) => parcel.status));
  const failed = order.parcels.some((parcel) => parcel.status === "delivery_failed");
  const eta = order.status === "pickup_failed" || returning || failed ? null : order.etaUtc;
  const firstName = driver?.state === "onTheWay" ? driver.firstName : null;
  const words = useTranslations();
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        {eta ? (
          <div>
            <p className="text-sm text-muted">{t("eta")}</p>
            <p className="font-display text-[34px] leading-tight font-bold">
              <ArrivalTime value={eta} from={order.etaFromUtc} />
            </p>
          </div>
        ) : (
          <span />
        )}
        <OrderStatusBadge status={order.status} returning={returning} failed={failed} />
      </div>
      {order.lossReported ? <Alert tone="warning">{t("lossReported")}</Alert> : null}
      {firstName ? (
        <div className="flex flex-wrap items-center gap-3 border-b border-line pb-4">
          <span aria-hidden="true">
            <Avatar name={firstName} tone="navy" />
          </span>
          <p className="min-w-0 flex-1 font-semibold break-words">
            <bdi>{firstName}</bdi>
          </p>
          <CallDriver
            code={order.code}
            canCall={driver?.canCall ?? false}
            onClosed={onChanged}
            icon
          />
          {chatShown ? (
            <button
              type="button"
              aria-label={words("driverChat.open")}
              onClick={() => chat.current?.()}
              className="inline-flex size-12 flex-none cursor-pointer items-center justify-center rounded-full bg-fill text-ink"
            >
              <Icon name="msg" />
            </button>
          ) : null}
        </div>
      ) : null}
      <OrderTimeline order={order} driver={driver} />
      <Problem code={order.code} />
      <OrderChatCard
        code={order.code}
        space="customer"
        orderStatus={order.status}
        driverState={driver?.state ?? null}
        openRef={chat}
        onShown={setChatShown}
      />
      <Number order={order} />
      <RouteCard order={order} />
      <PriceCard order={order} merchant={false} />
      <SenderCashReceipt order={order} onRetry={onChanged} />
      <Parcels order={order} onChanged={onChanged} />
      <Slip order={order} />
      <CancelPlacedOrder
        code={order.code}
        offer={order.cancelOffer}
        guarded
        onChanged={onChanged}
      />
    </>
  );
}

function Finished({ order, onChanged }: Props) {
  const t = useTranslations("orders.detail");
  const app = useTranslations("clientApp.orders");
  const account = useTranslations("account");
  const ended = order.timeline.findLast(
    (entry) => entry.kind === "order" && entry.status === order.status,
  );
  const { name } = order.recipient;
  return (
    <>
      <Card className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-3">
          <bdi className="min-w-0 font-semibold break-words">
            {name === CLOSED_ACCOUNT_NAME ? account("closedName") : name}
          </bdi>
          <OrderStatusBadge status={order.status} />
        </div>
        {ended ? (
          <p className="text-sm text-muted">
            <DateTime value={ended.atUtc} />
          </p>
        ) : null}
        <Number order={order} />
      </Card>
      {order.status === "canceled" ? <CanceledNotice cancel={order.cancel} /> : null}
      {order.lossReported ? <Alert tone="warning">{t("lossReported")}</Alert> : null}
      <Parcels order={order} onChanged={onChanged} proofFirst />
      <PriceCard order={order} merchant={false} />
      <OrderAgain order={order} inApp />
      <RepeatOrder order={order} inApp />
      <SenderCashReceipt order={order} onRetry={onChanged} />
      <Button as={Link} href={INVOICES_PATH} variant="secondary" size="lg" fullWidth>
        {app("invoice")}
      </Button>
      {order.rating?.state === "open" ? (
        <Button
          as={Link}
          href={`${ORDERS_PATH}/${order.code}/noter`}
          variant="secondary"
          size="lg"
          fullWidth
        >
          {app("rate")}
        </Button>
      ) : order.rating?.state === "rated" ? (
        <OrderRatingCard order={order} onChanged={onChanged} />
      ) : null}
      <Slip order={order} />
      <Problem code={order.code} />
      <RouteCard order={order} />
      <Card>
        <OrderTimeline order={order} driver={null} />
      </Card>
    </>
  );
}

function Number({ order }: { order: OrderDetail }) {
  const t = useTranslations("orders.detail");
  const offers = useTranslations("offers");
  const { count, fragile } = parcelSummary(order.parcels);
  return (
    <div className="flex flex-col gap-0.5">
      <Ltr mono className="self-start font-semibold">
        {order.code}
      </Ltr>
      <p className="text-sm text-muted">
        {t("summary", {
          service: offers(`${order.service}.name`),
          count,
          fragile: fragile ? "yes" : "no",
        })}
      </p>
    </div>
  );
}

function Parcels({ order, onChanged, proofFirst }: Props & { proofFirst?: boolean }) {
  const t = useTranslations("orders.detail");
  return (
    <section aria-label={t("parcels")}>
      <ul className="flex flex-col gap-4">
        {order.parcels.map((parcel) => (
          <li key={parcel.index}>
            <ParcelCard
              parcel={parcel}
              priceAsked={false}
              proofsFailed={order.proofsFailed}
              onRetry={onChanged}
              proofFirst={proofFirst}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function Slip({ order }: { order: OrderDetail }) {
  const t = useTranslations("orders.detail");
  const locale = useLocale() as Locale;
  if (!order.slipHref) return null;
  return (
    <ApiFileButton
      href={order.slipHref(locale)}
      fileName={`${order.code}.pdf`}
      variant="secondary"
      size="lg"
      fullWidth
    >
      <Icon name="dl" />
      {t("slip")}
    </ApiFileButton>
  );
}

/** "Un problème ?": a claim about this order. */
function Problem({ code }: { code: string }): ReactNode {
  const words = useTranslations("tracking.problem");
  if (!featureAvailable(profilePort(), "claims")) return null;
  return (
    <Button
      as={Link}
      href={{ pathname: CLAIM_PATH, query: { commande: code } }}
      variant="secondary"
      size="lg"
      fullWidth
    >
      {words("title")}
    </Button>
  );
}
