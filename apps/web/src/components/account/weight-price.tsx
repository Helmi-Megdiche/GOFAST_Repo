"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { Alert, Button, Card, Dialog, Icon, Ltr } from "@fastgo/ui";
import type { Locale } from "@fastgo/i18n";
import { formatKg } from "@fastgo/domain";
import { DateTime, Money } from "@/components/money";
import { AuthRequiredError, ServerError } from "@/lib/api/errors";
import { signInUrl } from "@/lib/api/unauthorized";
import { ordersPort } from "@/lib/data";
import type { OrderDetail, WeightPriceDecision, WeightPriceView } from "@/lib/data/account-orders";
import { NetworkError } from "@/lib/data/orders";
import { getSession } from "@/lib/data/session";

type Outcome = { kind: "accept" | "refuse" | "changed" | "running" };

const HELD: readonly string[] = ["taken", "at_depot", "delivery_failed", "in_transit"];
const TONES = {
  accept: "success",
  refuse: "info",
  changed: "warning",
  running: "warning",
} as const;

/**
 * R208 (RA9), merchant space: a parcel weighs more than declared, and the delivery waits until the
 * merchant accepts the new price. The answer sends the total that is on the screen (RV-05). Stays
 * mounted once the price is answered, to say what happened.
 */
export function WeightPriceCard({
  order,
  onChanged,
}: {
  order: OrderDetail;
  onChanged: () => void;
}) {
  const t = useTranslations("orders.detail.weightPrice");
  const locale = useLocale() as Locale;
  const [sending, setSending] = useState(false);
  // The price that was answered: its buttons stay off until the order has been read again.
  const [answered, setAnswered] = useState<WeightPriceView | null>(null);
  const [failed, setFailed] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [confirming, setConfirming] = useState(false);
  const busyRef = useRef(false);
  const messageRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (outcome) messageRef.current?.focus();
  }, [outcome]);

  const price =
    order.weightPrice && order.weightPrice.status !== "accepted" ? order.weightPrice : null;
  const busy = sending || (price !== null && price === answered);

  async function answer(decision: WeightPriceDecision, shown: WeightPriceView) {
    if (busyRef.current) return; // a double click sends one answer
    const session = getSession();
    if (!session) return;
    busyRef.current = true;
    setSending(true);
    setFailed(false);
    setOutcome(null);
    try {
      const result = await ordersPort().answerWeightPrice(
        session,
        order.code,
        decision,
        shown.totalMillimes,
      );
      setAnswered(shown);
      setOutcome({
        kind:
          result.status === "answered"
            ? decision
            : result.status === "running"
              ? "running"
              : "changed",
      });
      onChanged();
    } catch (error) {
      if (error instanceof AuthRequiredError) {
        window.location.assign(signInUrl(locale, window.location.pathname));
        return;
      }
      if (!(error instanceof NetworkError || error instanceof ServerError)) throw error;
      // The same answer twice is one answer (replay by state): the button is the retry.
      setFailed(true);
    } finally {
      busyRef.current = false;
      setSending(false);
    }
  }

  if (!price && !outcome) return null;

  return (
    <div className="flex flex-col gap-3">
      {outcome ? (
        <div ref={messageRef} tabIndex={-1} className="rounded-lg">
          <Alert tone={TONES[outcome.kind]}>{t(`outcome.${outcome.kind}`)}</Alert>
        </div>
      ) : null}
      {price ? (
        <>
          <PriceCard
            order={order}
            price={price}
            busy={busy}
            failed={failed}
            onAccept={() => void answer("accept", price)}
            onRefuse={() => setConfirming(true)}
          />
          <Dialog
            open={confirming && price.status === "pending"}
            onClose={() => setConfirming(false)}
            title={t("confirm.title")}
            actions={
              <>
                <Button type="submit" variant="ghost" autoFocus>
                  {t("confirm.back")}
                </Button>
                <Button type="submit" variant="danger" onClick={() => void answer("refuse", price)}>
                  {t("confirm.refuse")}
                </Button>
              </>
            }
          >
            <p>
              {t.rich("confirm.text", {
                amount: () => <Money millimes={price.previousTotalMillimes} />,
              })}
            </p>
          </Dialog>
        </>
      ) : null}
    </div>
  );
}

function PriceCard({
  order,
  price,
  busy,
  failed,
  onAccept,
  onRefuse,
}: {
  order: OrderDetail;
  price: WeightPriceView;
  busy: boolean;
  failed: boolean;
  onAccept: () => void;
  onRefuse: () => void;
}) {
  const t = useTranslations("orders.detail.weightPrice");
  const d = useTranslations("orders.detail");
  const locale = useLocale() as Locale;
  const kg = (grams: number) => <Ltr>{d("weightKg", { kg: formatKg(grams, locale) })}</Ltr>;
  // the parcels that can still leave: one that went back or was lost is not in this price
  const heavy = order.parcels.filter(
    (parcel) => parcel.weightOverTolerance && HELD.includes(parcel.status),
  );
  const refused = price.status === "refused";
  const { answeredAt } = price;

  return (
    <Card
      as="section"
      tone="orange"
      aria-labelledby="weight-price-title"
      className="flex flex-col gap-4 md:p-6"
    >
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-surface text-orange-dark">
          <Icon name="warn" />
        </span>
        <div className="flex min-w-0 flex-col gap-1">
          <h2 id="weight-price-title" className="text-h4">
            {t(refused ? "refusedTitle" : "title")}
          </h2>
          <p className="text-sm">
            {refused
              ? answeredAt
                ? t.rich("refusedOn", { date: () => <DateTime value={answeredAt} /> })
                : t("refused")
              : t("waiting", { count: Math.max(heavy.length, 1) })}
          </p>
        </div>
      </div>

      {heavy.length > 0 ? (
        <ul className="flex flex-col gap-1 text-sm">
          {heavy.map((parcel) => (
            <li key={parcel.index}>
              {t.rich("parcel", {
                n: () => <Ltr>{parcel.index}</Ltr>,
                declared: () => kg(parcel.weightDeclaredG),
                measured: () => <b className="font-semibold">{kg(parcel.weightMeasuredG!)}</b>,
              })}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex flex-col gap-4 lg:flex-row lg:items-stretch">
        <dl className="grid min-w-0 flex-1 grid-cols-2 gap-x-6 gap-y-3 rounded-lg border border-orange-border bg-surface p-4 sm:flex sm:items-center sm:gap-x-10 sm:px-6">
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-muted">{t("oldPrice")}</dt>
            <dd className="text-lg font-semibold text-muted">
              <Money millimes={price.previousTotalMillimes} />
            </dd>
          </div>
          <div className="flex flex-col gap-0.5">
            <dt className="text-xs text-muted">{t("difference")}</dt>
            <dd className="text-lg font-semibold">
              <Ltr>
                + <Money millimes={price.totalMillimes - price.previousTotalMillimes} />
              </Ltr>
            </dd>
          </div>
          <div className="col-span-2 flex flex-col border-t border-line pt-3 sm:ms-auto sm:border-s sm:border-t-0 sm:ps-8 sm:pt-0">
            <dt className="text-sm font-semibold text-ink">{t("newPrice")}</dt>
            <dd className="font-display text-[34px] leading-tight font-bold whitespace-nowrap text-ink">
              <Money millimes={price.totalMillimes} />
            </dd>
          </div>
        </dl>
        <div className="flex flex-col gap-3 sm:flex-row lg:w-60 lg:shrink-0 lg:flex-col lg:justify-center">
          <Button size="lg" disabled={busy} onClick={onAccept}>
            <span>
              {t.rich("accept", { amount: () => <Money millimes={price.totalMillimes} /> })}
            </span>
          </Button>
          {refused ? null : (
            <Button size="lg" variant="secondary" disabled={busy} onClick={onRefuse}>
              {t("refuse")}
            </Button>
          )}
        </div>
      </div>
      {failed ? <Alert tone="error">{t("failed")}</Alert> : null}
    </Card>
  );
}
