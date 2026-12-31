"use client";

import { parcelSummary } from "@/lib/data/order-summary";
import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  Icon,
  KeyValue,
  Ltr,
  Timeline,
  TimelineItem,
} from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { CLOSED_ACCOUNT_NAME } from "@/lib/data/order-model";
import { CancelPlacedOrder, CanceledNotice } from "@/components/order/cancel-placed-order";
import { DateTime, Money } from "@/components/money";
import { SenderCashReceipt } from "@/components/cash-receipt";
import { ApiFileButton, ApiImage, inAppFile } from "@/components/api-file";
import { PictureDialog } from "@/components/picture-dialog";
import { Link } from "@/i18n/navigation";
import type { OrderDetail, OrderDetailResult, ParcelView } from "@/lib/data/account-orders";
import { ordersPort, profilePort } from "@/lib/data";
import { FINAL_ORDER_STATES } from "@/lib/data/states";
import { watchOrder } from "@/lib/data/order-watch";
import { formatKg } from "@fastgo/domain";
import { ORDER_SPACES, type OrderSpace } from "@/lib/account/order-space";
import { CallDriver } from "@/components/call/call-driver";
import { OrderChatCard } from "@/components/chat/order-chat-card";
import { OrderRatingCard } from "@/components/rating/order-rating-card";
import { comingStep, returningCount } from "@/lib/order/progress";
import { OrderHero } from "@/components/order/order-hero";
import { OrderAgain } from "@/components/order/order-again";
import { PromoCodeText } from "@/components/order/promo-code";
import { RepeatOrder } from "@/components/recurring/repeat-order";
import { WeightPriceCard } from "./weight-price";
import { useLoader, type Loaded } from "./use-loader";
import { featureAvailable } from "./feature-available";
import { DriverBlock } from "@/components/map/driver-block";
import { useDeliveryDriver } from "@/components/map/use-delivery-driver";
import { NO_DRIVER, type DeliveryDriverView } from "@/lib/data/delivery-driver";
import { getSession } from "@/lib/data/session";
import { LoadingHero } from "./loading-shapes";

/** C03 (ESP-04, SUI-05, CMD-08): one order of the account, from the event log. */
export function OrderDetailView({ code, space }: { code: string; space: OrderSpace }) {
  const { base, merchant } = ORDER_SPACES[space];
  const m = useTranslations("merchantOrders");
  const t = useTranslations("orders.detail");
  const { state, reload, refresh } = useOrderDetail(code);

  if (state.status !== "ready" || state.data.status === "notFound") {
    return (
      <OrderUnavailable
        state={state}
        reload={reload}
        base={base}
        back={merchant ? m("title") : t("back")}
      />
    );
  }
  return (
    <Found
      order={state.data.order}
      space={space}
      onChanged={reload}
      // SUI-06: quiet, so a failed read takes nothing off the screen.
      onDeliveryOver={refresh}
    />
  );
}

/** The pieces below are also composed by the Android app's order screen (apps/client). */
export function useOrderDetail(code: string) {
  const loader = useLoader((session) => ordersPort().getOrderDetail(session, code), code);
  const { state, refresh } = loader;
  const status =
    state.status === "ready" && state.data.status === "found" ? state.data.order.status : null;
  // GH-616: the order moves on while its screen is open. In transit has its own watch (the driver).
  const watched =
    status !== null && status !== "in_transit" && !FINAL_ORDER_STATES.includes(status);
  const latest = useRef(refresh);
  useEffect(() => {
    latest.current = refresh;
  });
  useEffect(() => {
    if (!watched) return;
    return watchOrder({
      refresh: () => latest.current(),
      // A pop-up asks about the order as it is shown: no read starts under it.
      blocked: () => document.querySelector("dialog[open]") !== null,
      doc: document,
    });
  }, [code, watched]);
  return loader;
}

/** Loading, failed or not found. */
export function OrderUnavailable({
  state,
  reload,
  base,
  back,
}: {
  state: Loaded<OrderDetailResult>;
  reload: () => void;
  base: string;
  back: string;
}) {
  const t = useTranslations("orders.detail");
  if (state.status === "loading") {
    return <LoadingHero>{t("loading")}</LoadingHero>;
  }
  if (state.status === "error") {
    return (
      <Alert tone="error">
        <span className="flex flex-col items-start gap-2">
          {t("error.title")}
          <Button size="sm" variant="secondary" onClick={reload}>
            {t("error.retry")}
          </Button>
        </span>
      </Alert>
    );
  }
  return (
    <Card className="flex flex-col items-start gap-3">
      <h2 className="text-h4">{t("notFound.title")}</h2>
      <p className="text-muted">{t("notFound.text")}</p>
      <Button as={Link} href={base} variant="secondary">
        {back}
      </Button>
    </Card>
  );
}

/** SUI-08 (mockup AC13): the driver's row with the masked call. Nothing at all when the server offers no call. */
function DriverRow({
  driver,
  code,
  onClosed,
}: {
  driver: DeliveryDriverView | null;
  code: string;
  onClosed: () => void;
}) {
  const firstName = driver?.canCall ? driver.firstName : null;
  return (
    <div className="flex flex-wrap items-center gap-3 empty:hidden">
      {firstName ? (
        // The face and the name stay together: on a narrow screen the button goes below them.
        <div className="flex min-w-0 flex-auto items-center gap-3">
          <span aria-hidden="true">
            <Avatar name={firstName} tone="navy" />
          </span>
          <p className="min-w-0 font-semibold break-words">
            <bdi>{firstName}</bdi>
          </p>
        </div>
      ) : null}
      <CallDriver code={code} canCall={driver?.canCall ?? false} onClosed={onClosed} />
    </div>
  );
}

/** SUI-06: the driver of an order in transit. */
export function useOrderDriver(order: OrderDetail | null, onOver: () => Promise<boolean>) {
  return useDeliveryDriver({
    id: order?.code ?? "",
    active:
      order?.status === "in_transit" &&
      returningCount(order.parcels.map((parcel) => parcel.status)) === 0,
    read: async () => {
      const session = getSession();
      return session && order ? ordersPort().getOrderDriver(session, order.code) : NO_DRIVER;
    },
    onOver,
  });
}

function Found({
  order,
  space,
  onChanged,
  onDeliveryOver,
}: {
  order: OrderDetail;
  space: OrderSpace;
  onChanged: () => void;
  onDeliveryOver: () => Promise<boolean>;
}) {
  const { base, merchant } = ORDER_SPACES[space];
  const m = useTranslations("merchantOrders");
  const t = useTranslations("orders.detail");
  const o = useTranslations("offers");
  const failure = useTranslations("parcels.failure");
  const driver = useOrderDriver(order, onDeliveryOver);
  const { count, fragile } = parcelSummary(order.parcels);
  const summary = t("summary", {
    service: o(`${order.service}.name`),
    count,
    fragile: fragile ? "yes" : "no",
  });
  const statuses = order.parcels.map((parcel) => parcel.status);
  // R503: a parcel that waits for a decision. One that left again is under way like the others.
  const failed = order.parcels.filter((parcel) => parcel.status === "delivery_failed");
  return (
    <div className="flex flex-col gap-4 sm:gap-6">
      <Link
        href={base}
        className="flex items-center gap-1.5 self-start text-sm font-semibold text-orange-dark"
      >
        <Icon name="al" size="sm" />
        {merchant ? m("title") : t("back")}
      </Link>

      {/* On a phone the status comes first: its card carries the number and this line. */}
      <div className="hidden min-w-0 flex-col gap-1 sm:flex">
        <Ltr mono className="self-start text-2xl font-semibold text-ink">
          {order.code}
        </Ltr>
        <p className="text-muted">{summary}</p>
      </div>

      <div className="grid items-start gap-4 sm:gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="flex min-w-0 flex-col gap-4">
          <OrderHero
            status={order.status}
            code={<span className="sm:hidden">{order.code}</span>}
            etaUtc={order.etaUtc}
            etaFromUtc={order.etaFromUtc}
            deliveryFailed={failed.length > 0}
            returning={returningCount(statuses)}
            parcelCount={count}
            ended={{
              parcelStatuses: statuses,
              history: order.timeline.filter((entry) => entry.kind === "order"),
            }}
          >
            {failed.map((parcel) =>
              parcel.failureReason ? (
                <p key={parcel.index} className="text-sm">
                  {t.rich("timeline.deliveryFailed", {
                    n: () => <Ltr>{parcel.index}</Ltr>,
                    reason: failure(parcel.failureReason),
                  })}
                </p>
              ) : null,
            )}
            {/* R503: the merchant has nothing to decide, so say who does. */}
            {merchant && failed.length > 0 ? (
              <p className="text-sm">{t("recipientChooses")}</p>
            ) : null}
            <p className="text-sm text-muted sm:hidden">{summary}</p>
          </OrderHero>
          {order.lossReported ? <Alert tone="warning">{t("lossReported")}</Alert> : null}
          {order.status === "canceled" ? <CanceledNotice cancel={order.cancel} /> : null}
          {merchant ? <WeightPriceCard order={order} onChanged={onChanged} /> : null}
          <OrderRatingCard key={order.code} order={order} onChanged={onChanged} />
          <Card className="flex min-w-0 flex-col gap-5">
            <DriverRow driver={driver} code={order.code} onClosed={onChanged} />
            <DriverBlock driver={driver} />
            <OrderTimeline order={order} driver={driver} />
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <OrderAgain order={order} />
          <OrderActions order={order} space={space} onChanged={onChanged} />
          <RouteCard order={order} />
          <PriceCard order={order} merchant={merchant} />
          <SenderCashReceipt order={order} onRetry={onChanged} />
          <OrderChatCard
            key={order.code}
            code={order.code}
            space={space}
            orderStatus={order.status}
            driverState={driver?.state ?? null}
          />
        </div>
      </div>

      <section aria-labelledby="parcels-title" className="flex flex-col gap-3">
        <h2 id="parcels-title" className="text-h4">
          {t("parcels")}
        </h2>
        <ul className="grid gap-4 md:grid-cols-2">
          {order.parcels.map((parcel) => (
            <li key={parcel.index}>
              <ParcelCard
                parcel={parcel}
                priceAsked={merchant && order.weightPrice !== null}
                proofsFailed={order.proofsFailed}
                onRetry={onChanged}
              />
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

/** What can be done with this order: one line each, "Annuler la commande" last. */
function OrderActions({
  order,
  space,
  onChanged,
}: {
  order: OrderDetail;
  space: OrderSpace;
  onChanged: () => void;
}) {
  const locale = useLocale() as Locale;
  const t = useTranslations("orders.detail");
  return (
    <Card
      flush
      as="ul"
      className="[&>li:empty]:hidden [&>li:not(:first-child)]:border-t [&>li:not(:first-child)]:border-line"
    >
      {order.slipHref ? (
        <li>
          <ApiFileButton href={order.slipHref(locale)} fileName={`${order.code}.pdf`} variant="row">
            <Icon name="dl" />
            {t("slip")}
          </ApiFileButton>
        </li>
      ) : null}
      {featureAvailable(profilePort(), "claims") ? (
        <li>
          <Button
            as={Link}
            href={{
              pathname: `${ORDER_SPACES[space].claims}/nouvelle`,
              query: { commande: order.code },
            }}
            variant="row"
          >
            <Icon name="warn" />
            {t("report")}
          </Button>
        </li>
      ) : null}
      <li>
        <RepeatOrder order={order} space={space} row />
      </li>
      <li>
        <CancelPlacedOrder
          code={order.code}
          offer={order.cancelOffer}
          guarded
          look="row"
          onChanged={onChanged}
        />
      </li>
    </Card>
  );
}

export function OrderTimeline({
  order,
  driver,
}: {
  order: OrderDetail;
  driver: DeliveryDriverView | null;
}) {
  const t = useTranslations("orders.detail");
  const status = useTranslations("orders.status");
  const failure = useTranslations("parcels.failure");
  const d = useTranslations("driverTracking");
  const final = FINAL_ORDER_STATES.includes(order.status);
  const coming = comingStep(
    order.status,
    order.parcels.map((parcel) => parcel.status),
  );
  const timeline = [...order.timeline].reverse();
  return (
    <Timeline aria-label={t("history")}>
      {timeline.map((entry, index) => (
        <TimelineItem
          key={`${entry.atUtc}-${entry.kind}-${entry.kind === "order" ? entry.status : entry.parcelIndex}`}
          state={index === 0 && !final ? "current" : "done"}
        >
          <b className="font-semibold">
            {entry.kind === "order"
              ? status(entry.status)
              : entry.reason
                ? t.rich("timeline.deliveryFailed", {
                    n: () => <Ltr>{entry.parcelIndex}</Ltr>,
                    reason: failure(entry.reason),
                  })
                : t.rich("timeline.deliveryFailedNoReason", {
                    n: () => <Ltr>{entry.parcelIndex}</Ltr>,
                  })}
          </b>
          <br />
          <span className="text-muted">
            {index === 0 &&
            entry.kind === "order" &&
            entry.status === "in_transit" &&
            driver?.state === "onTheWay" &&
            driver.firstName ? (
              d.rich("timeline", {
                date: () => <DateTime value={entry.atUtc} />,
                name: () => <bdi>{driver.firstName}</bdi>,
              })
            ) : (
              <DateTime value={entry.atUtc} />
            )}
          </span>
        </TimelineItem>
      ))}
      {coming === null ? null : (
        <TimelineItem state="todo" className="text-muted">
          {status(coming)}
        </TimelineItem>
      )}
    </Timeline>
  );
}

export function RouteCard({ order }: { order: OrderDetail }) {
  const t = useTranslations("orders.detail");
  const account = useTranslations("account");
  // R105: a closed account has no name; a missing address is left out, never a blank in the sentence.
  const party = (key: "from" | "to", who: { name: string; address: string | null }) => {
    const name = who.name === CLOSED_ACCOUNT_NAME ? account("closedName") : who.name;
    return who.address
      ? t(key, { name, address: who.address })
      : t(key === "from" ? "fromNoAddress" : "toNoAddress", { name });
  };
  return (
    <Card as="section" aria-labelledby="route-title" className="flex flex-col gap-2">
      <h2 id="route-title" className="text-h4">
        {t("route")}
      </h2>
      <p className="text-sm">{party("from", order.sender)}</p>
      <p className="text-sm">{party("to", order.recipient)}</p>
    </Card>
  );
}

export function PriceCard({ order, merchant }: { order: OrderDetail; merchant: boolean }) {
  const m = useTranslations("merchantOrders");
  const t = useTranslations("orders.detail");
  const p = useTranslations("placeholders");
  const review = useTranslations("order.review");
  const price = useTranslations("order.price");
  const accepted = merchant && order.weightPrice?.status === "accepted" ? order.weightPrice : null;
  return (
    <Card as="section" aria-labelledby="price-title" className="flex flex-col gap-3">
      <h2 id="price-title" className="text-h4">
        {t("price")}
      </h2>
      <KeyValue
        items={[
          ...order.priceLines.flatMap((line) => {
            // R207: each surcharge by its name, in place of the line that sums them.
            if (line.kind === "surcharge" && order.surcharges?.length)
              return order.surcharges.map((part) => ({
                term: price("lines.namedSurcharge", {
                  name: price(`surchargeNames.${part.code}`),
                }),
                value: <Money millimes={part.millimes} />,
              }));
            return [
              {
                term:
                  line.kind === "discount" && order.promoCode
                    ? price.rich("discountWithCode", {
                        code: () => <PromoCodeText code={order.promoCode!} />,
                      })
                    : t(`priceLines.${line.kind}`),
                value: line.millimes === null ? p("price") : <Money millimes={line.millimes} />,
              },
            ];
          }),
          { term: <b>{t("total")}</b>, value: <Money millimes={order.totalMillimes} /> },
          ...(order.codTotalMillimes > 0
            ? [
                {
                  term: m("codAmount"),
                  value: <Money millimes={order.codTotalMillimes} />,
                },
              ]
            : []),
          { term: t("payment"), value: review(`payments.${order.paymentMode}.title`) },
        ]}
      />
      {accepted?.answeredAt ? (
        <p className="flex items-center gap-2 border-t border-line pt-3 text-sm text-muted">
          <Icon name="ok" size="sm" className="shrink-0 text-success" />
          <span>
            {t.rich("weightPrice.acceptedOn", {
              date: () => <DateTime value={accepted.answeredAt!} />,
            })}
          </span>
        </p>
      ) : null}
    </Card>
  );
}

export function ParcelCard({
  parcel,
  priceAsked,
  proofsFailed,
  onRetry,
  proofFirst = false,
}: {
  parcel: ParcelView;
  /** R208: the merchant answers the new price above, so "you will be told" is not said. */
  priceAsked: boolean;
  proofsFailed: boolean;
  onRetry: () => void;
  /** AC14, the app's finished order: the proof above the parcel's details. */
  proofFirst?: boolean;
}) {
  const t = useTranslations("orders.detail");
  const m = useTranslations("merchantOrders");
  const statuses = useTranslations("parcels.status");
  const failure = useTranslations("parcels.failure");
  const locale = useLocale() as Locale;
  const kg = (grams: number) => <Ltr>{t("weightKg", { kg: formatKg(grams, locale) })}</Ltr>;

  return (
    <Card className="flex h-full flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-h5 font-semibold">
          {t.rich("parcel", { n: () => <Ltr>{parcel.index}</Ltr> })}
        </h3>
        <Badge tone={parcel.status === "handed_over" ? "success" : "neutral"}>
          {statuses(parcel.status)}
        </Badge>
      </div>
      {proofFirst && parcel.proof ? <ProofBlock proof={parcel.proof} /> : null}
      <KeyValue
        items={[
          { term: t("barcode"), value: <Ltr mono>{parcel.barcode}</Ltr> },
          ...(parcel.codMillimes > 0
            ? [{ term: m("codAmount"), value: <Money millimes={parcel.codMillimes} /> }]
            : []),
          ...(parcel.attempts > 0
            ? [{ term: t("attempts"), value: <Ltr>{parcel.attempts}</Ltr> }]
            : []),
          ...(parcel.failureReason
            ? [{ term: t("failureReason"), value: failure(parcel.failureReason) }]
            : []),
          { term: t("weightDeclared"), value: kg(parcel.weightDeclaredG) },
          ...(parcel.weightMeasuredG != null
            ? [{ term: t("weightMeasured"), value: kg(parcel.weightMeasuredG) }]
            : []),
        ]}
      />
      {parcel.weightOverTolerance ? (
        <Alert tone="warning">
          {t(priceAsked ? "weightOverShort" : "weightOver", {
            tolerance: formatKg(parcel.weightToleranceG, locale),
          })}
        </Alert>
      ) : null}
      {!proofFirst && parcel.proof ? <ProofBlock proof={parcel.proof} /> : null}
      {proofsFailed && parcel.status === "handed_over" ? (
        <Alert tone="warning">
          <span className="flex flex-col items-start gap-2">
            {t("proofsFailed")}
            <Button size="sm" variant="secondary" onClick={onRetry}>
              {t("error.retry")}
            </Button>
          </span>
        </Alert>
      ) : null}
    </Card>
  );
}

type Proof = NonNullable<ParcelView["proof"]>;

/** SUI-05: what happened at the door, when, and the pictures the driver took. */
function ProofBlock({ proof }: { proof: Proof }) {
  const t = useTranslations("orders.detail");
  const has = (kind: Proof["images"][number]["kind"]) => proof.images.some((i) => i.kind === kind);
  // Erased images (D9) with no code leave nothing to claim: only the time shows (RV-28).
  const how = proof.codeVerified
    ? "proofCode"
    : !has("photo")
      ? null
      : has("signature")
        ? "proofSignaturePhoto"
        : "proofPhoto";

  return (
    <div className="flex flex-col gap-1 border-t border-line pt-3 text-sm">
      <p className="font-semibold">{t("proof")}</p>
      {how ? (
        <p className="flex items-center gap-2">
          {how === "proofCode" ? <Icon name="ok" className="shrink-0 text-success" /> : null}
          {t(how)}
        </p>
      ) : null}
      <p className="text-muted">
        {t.rich("proofAt", { date: () => <DateTime value={proof.capturedAt} /> })}
      </p>
      {proof.images.length > 0 ? (
        <div className="mt-2 grid grid-cols-2 gap-3">
          {proof.images.map((image) => (
            <ProofImage key={image.src} image={image} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function ProofImage({ image }: { image: Proof["images"][number] }) {
  const t = useTranslations("orders.detail");
  const dialog = useTranslations("claims.detail");
  const [failed, setFailed] = useState(false);
  /** Android app: the object URL of the thumbnail, shown full screen. */
  const [full, setFull] = useState<string | null>(null);
  const signature = image.kind === "signature";
  const name = t(signature ? "signature" : "photo");
  const open = t(signature ? "openSignature" : "openPhoto");
  const frame = `block aspect-[4/3] overflow-hidden rounded-lg border border-line ${signature ? "bg-white p-2" : ""}`;
  const picture = (
    <ApiImage
      src={image.src}
      alt=""
      onError={() => setFailed(true)}
      className={`size-full ${signature ? "object-contain" : "object-cover"}`}
    />
  );

  return (
    <figure className="flex min-w-0 flex-col gap-1">
      {failed ? (
        <p className="flex aspect-[4/3] items-center justify-center rounded-lg border border-line p-2 text-center text-muted">
          {t("imageFailed")}
        </p>
      ) : inAppFile(image.src) ? (
        // No new tab and no download in the app: the tap shows the picture full screen.
        <button
          type="button"
          aria-label={open}
          onClick={(event) => setFull(event.currentTarget.querySelector("img")?.src ?? null)}
          className={`${frame} w-full`}
        >
          {picture}
        </button>
      ) : (
        <a href={image.src} target="_blank" rel="noopener" aria-label={open} className={frame}>
          {picture}
        </a>
      )}
      {full ? (
        <PictureDialog
          src={full}
          alt={name}
          title={name}
          closeLabel={dialog("close")}
          failedText={t("imageFailed")}
          onClose={() => setFull(null)}
        />
      ) : null}
      <figcaption className="text-center text-muted">{name}</figcaption>
    </figure>
  );
}
