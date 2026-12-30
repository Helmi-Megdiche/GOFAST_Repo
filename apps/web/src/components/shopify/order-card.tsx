"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, Dialog, Field, Ltr, type BadgeTone } from "@fastgo/ui";
import { DelegationSelect } from "@/components/order/delegation-select";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import type { Catalog } from "@/lib/data/ports";
import {
  ShopifyApiError,
  ShopifyUnavailableError,
  type ShopifyApi,
  type ShopifyOrder,
} from "@/lib/shopify/api";
import { reasonKey } from "@/lib/shopify/reasons";

/** A new price that nobody answered, or that was refused and can still be accepted (R208). */
const openPrice = (order: ShopifyOrder) =>
  order.weight_price && order.weight_price.status !== "accepted" ? order.weight_price : null;

/** Canceled in the shop while the delivery goes on. */
const stillRunning = (order: ShopifyOrder) =>
  order.canceled_in_shop && order.status !== "canceled" && order.status !== "delivered";

/** These come first in the list. */
export const needsSomebody = (order: ShopifyOrder) =>
  order.state === "refused" ||
  order.reason === "manual" ||
  openPrice(order)?.status === "pending" ||
  stillRunning(order) ||
  order.data_requested_at !== null;

function sendKind(order: ShopifyOrder, live: boolean) {
  if (order.reason === "unknown") return "checked" as const;
  if (order.state === "waiting" && order.reason === "manual") return "send" as const;
  if (order.state === "refused") return "again" as const;
  // A test order once the key is live, or a canceled delivery: one more is allowed.
  if (order.state === "sent" && ((order.test && live) || order.status === "canceled"))
    return "again" as const;
  return null;
}

export function OrderCard({
  order,
  api,
  live,
  zones,
  onChange,
  onReload,
  onUnavailable,
}: {
  order: ShopifyOrder;
  api: ShopifyApi;
  /** The key in use is a live one. */
  live: boolean;
  zones: Catalog["zones"] | null;
  onChange: (order: ShopifyOrder) => void;
  onReload: () => void;
  onUnavailable: () => void;
}) {
  const t = useTranslations("shopifyApp");
  const [area, setArea] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "success" | "error"; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const busyRef = useRef(false);

  const kind = sendKind(order, live);
  const needsArea = order.reason === "recipient.city:outOfZone";
  const price = openPrice(order);
  const headingId = `order-${order.id}`;

  async function run(
    action: () => Promise<{ tone: "success" | "error"; text: string } | null>,
    refused: (error: ShopifyApiError) => string,
  ) {
    if (busyRef.current) return; // a double click sends one call
    busyRef.current = true;
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await action());
    } catch (error) {
      if (error instanceof ShopifyUnavailableError) return onUnavailable();
      if (error instanceof ShopifyApiError) {
        setMessage({ tone: "error", text: refused(error) });
        // The order is no longer what is on the screen.
        if (error.status === 409 || error.status === 404 || error.status === 422) onReload();
      } else {
        setMessage({ tone: "error", text: t("error.network") });
        // The answer was lost: the server may have done it, so the order is read again.
        onReload();
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const send = () => {
    if (needsArea && !area) return setMessage({ tone: "error", text: t("order.needArea") });
    void run(
      async () => {
        const next = await api.send(order.id, {
          checked: kind === "checked",
          ...(needsArea ? { city: area } : {}),
        });
        onChange(next);
        return null;
      },
      (error) =>
        error.reason === "state:alreadySent"
          ? t("order.alreadySent")
          : error.reason === "state:notChecked"
            ? t("order.notChecked")
            : error.reason === "city:outOfZone"
              ? t("order.areaRefused")
              : t(error.status === 429 ? "error.tooMany" : "error.failed"),
    );
  };

  const answer = (decision: "accept" | "refuse", total: number) =>
    void run(
      async () => {
        const next = await api.answerWeightPrice(order.id, {
          decision,
          total_millimes: total,
        });
        onChange({ ...order, weight_price: next });
        onReload();
        return {
          tone: "success",
          text: t(decision === "accept" ? "weight.accepted" : "weight.refusedDone"),
        };
      },
      (error) =>
        error.reason === "total_millimes:quoteChanged"
          ? t("weight.changed")
          : error.reason === "decision:deliveryRunning"
            ? t("weight.running")
            : error.reason === "decision:notWaiting"
              ? t("weight.notWaiting")
              : t(error.status === 429 ? "error.tooMany" : "error.failed"),
    );

  const status = order.status ? t(`status.${order.status}`) : t("order.sent");
  const badge: { text: string; tone: BadgeTone } =
    order.reason === "unknown"
      ? { text: t("order.unknown"), tone: "warning" }
      : order.state === "sent"
        ? {
            text: order.test ? t("order.testStatus", { status }) : status,
            tone: order.status === "delivered" ? "success" : "info",
          }
        : {
            text: t(`order.${order.state}`),
            tone: order.state === "refused" ? "danger" : "neutral",
          };

  return (
    <Card as="article" aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-lg font-semibold break-all">
          {order.name ? <Ltr>{order.name}</Ltr> : t("orders.unnamed")}
        </h3>
        <Badge tone={badge.tone}>{badge.text}</Badge>
      </div>

      {order.reason ? (
        <p className="text-sm">{t(`reason.${reasonKey(order.reason)}`)}</p>
      ) : order.state === "queued" ? (
        <p className="text-sm">{t("order.queuedText")}</p>
      ) : null}

      {stillRunning(order) ? (
        <Alert tone="warning">
          <span className="flex flex-col items-start gap-1">
            {t("order.canceledInShop")}
            <SpaceLink label={t("order.cancelLink")} />
          </span>
        </Alert>
      ) : null}
      {order.data_requested_at ? (
        <Alert tone="info">
          <span className="flex flex-col items-start gap-1">
            <span>
              {t.rich("order.dataRequest", {
                date: () => <DateTime value={order.data_requested_at!} />,
              })}
            </span>
            <SpaceLink label={t("order.openSpace")} />
          </span>
        </Alert>
      ) : null}

      {order.tracking_number || order.total_millimes !== null || order.city ? (
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 text-sm">
          {order.tracking_number ? (
            <>
              <dt className="text-muted">{t("order.trackingNumber")}</dt>
              <dd className="text-end whitespace-nowrap">
                {order.tracking_url ? (
                  <a
                    href={order.tracking_url}
                    target="_blank"
                    rel="noopener"
                    className="font-semibold text-orange-dark underline"
                  >
                    <Ltr>{order.tracking_number}</Ltr>
                  </a>
                ) : (
                  <Ltr>{order.tracking_number}</Ltr>
                )}
              </dd>
            </>
          ) : null}
          {order.total_millimes !== null ? (
            <>
              <dt className="text-muted">{t("order.price")}</dt>
              <dd className="text-end">
                <Money millimes={order.total_millimes} />
              </dd>
            </>
          ) : null}
          {order.cod_millimes !== null ? (
            <>
              <dt className="text-muted">{t("order.toCollect")}</dt>
              <dd className="text-end">
                <Money millimes={order.cod_millimes} />
              </dd>
            </>
          ) : null}
          {order.city ? (
            <>
              <dt className="text-muted">{t("order.area")}</dt>
              <dd className="text-end">{order.city}</dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {price ? (
        <Card tone="orange" className="flex flex-col gap-2 p-4">
          <h4 className="font-semibold">
            {t(price.status === "refused" ? "weight.refusedTitle" : "weight.title")}
          </h4>
          <p className="text-sm">
            {t(price.status === "refused" ? "weight.refusedText" : "weight.text")}
          </p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 text-sm">
            <dt>{t("weight.old")}</dt>
            <dd className="text-end">
              <Money millimes={price.previous_total_millimes} />
            </dd>
            <dt className="font-semibold">{t("weight.new")}</dt>
            <dd className="text-end font-semibold">
              <Money millimes={price.total_millimes} />
            </dd>
          </dl>
          <div className="flex flex-wrap gap-2">
            <Button disabled={busy} onClick={() => answer("accept", price.total_millimes)}>
              <span>
                {t.rich("weight.accept", {
                  amount: () => <Money millimes={price.total_millimes} />,
                })}
              </span>
            </Button>
            {price.status === "pending" ? (
              <Button variant="secondary" disabled={busy} onClick={() => setConfirming(true)}>
                {t("weight.refuse")}
              </Button>
            ) : null}
          </div>
          <Dialog
            open={confirming && price.status === "pending"}
            onClose={() => setConfirming(false)}
            title={t("weight.confirmTitle")}
            actions={
              <>
                <Button type="submit" variant="ghost" autoFocus>
                  {t("weight.confirmBack")}
                </Button>
                <Button
                  type="submit"
                  variant="danger"
                  onClick={() => answer("refuse", price.total_millimes)}
                >
                  {t("weight.confirm")}
                </Button>
              </>
            }
          >
            <p>
              {t.rich("weight.confirmText", {
                amount: () => <Money millimes={price.previous_total_millimes} />,
              })}
            </p>
          </Dialog>
        </Card>
      ) : null}

      {kind ? (
        <div className="flex flex-col gap-3">
          {needsArea && zones ? (
            <Field label={t("order.area")} required>
              <DelegationSelect
                zones={zones.map((zone) => ({ ...zone, id: zone.name }))}
                emptyLabel={t("order.chooseArea")}
                value={area}
                onChange={(event) => setArea(event.target.value)}
              />
            </Field>
          ) : null}
          {kind === "checked" ? <SpaceLink label={t("order.checkSpace")} /> : null}
          <Button
            variant={kind === "checked" ? "secondary" : "primary"}
            className="sm:self-start"
            disabled={busy}
            onClick={send}
            aria-describedby={headingId}
          >
            {t(
              kind === "send"
                ? "order.send"
                : kind === "again"
                  ? "order.sendAgain"
                  : "order.checkedSend",
            )}
          </Button>
        </div>
      ) : null}

      {message ? <Alert tone={message.tone}>{message.text}</Alert> : null}
    </Card>
  );
}

/** The merchant space, in another tab: the frame stays on the app. */
function SpaceLink({ label }: { label: string }) {
  return (
    <Link
      href="/pro/commandes"
      target="_blank"
      rel="noopener"
      className="text-sm font-semibold text-orange-dark underline"
    >
      {label}
    </Link>
  );
}
