"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Button, Card, cn, Container, Timeline, TimelineItem } from "@fastgo/ui";
import { RECIPIENT_LINK_AFTER_DELIVERY_MS } from "@fastgo/domain";
import { CashReceiptCard } from "@/components/cash-receipt";
import { DateTime, Money } from "@/components/money";
import { ArrivalTime } from "@/components/arrival-time";
import { OrderStatusBadge } from "@/components/account/order-status";
import { EndedSummary } from "@/components/ended-summary";
import { Link } from "@/i18n/navigation";
import { RecipientRatingCard } from "@/components/rating/recipient-rating-card";
import { RecipientFailure } from "./recipient-failure";
import { RecipientLanguage } from "./recipient-language";
import { RecipientShare } from "./recipient-share";
import { useReceiptWatch } from "./use-receipt-watch";
import { arrivalOf } from "@/lib/order/arrival";
import { DriverBlock } from "@/components/map/driver-block";
import { useDeliveryDriver } from "@/components/map/use-delivery-driver";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkResult, RecipientLinkView as View } from "@/lib/data/recipient-links";
import { FINAL_ORDER_STATES } from "@/lib/data/states";

/**
 * SUI-02 (D1): what the recipient sees through the personal link of the SMS: the estimated time, the amount to pay in cash, the
 * code to give at handover and the history. SUI-03: the language switch, sharing a position and a note (D2), and after a failed
 * delivery the reason and the choice of a new window (D4, D3). Reading needs no account; acting is a PATCH with the token.
 * A dead link (unknown, expired, ended) is one page that does not say why.
 */
export function RecipientLinkView({ token }: { token: string }) {
  const t = useTranslations("recipientLink");
  const tr = useTranslations("tracking");
  const [stored, setStored] = useState<{ token: string; result: RecipientLinkResult } | null>(null);

  useEffect(() => {
    let cancelled = false;
    ordersPort()
      .lookupRecipientLink(token)
      .then(
        (result) => !cancelled && setStored({ token, result }),
        () => !cancelled && setStored({ token, result: { status: "unavailable" } }),
      );
    return () => {
      cancelled = true;
    };
  }, [token]);

  const result = stored?.token === token ? stored.result : null;

  return (
    <Container className="flex max-w-[560px]! flex-col gap-4 py-6">
      {result === null ? (
        <>
          <h1 className="text-h3">{t("title")}</h1>
          <Card className="text-muted">{tr("searching")}</Card>
        </>
      ) : result.status === "found" ? (
        <Found
          key={token}
          token={token}
          initial={result.link}
          onDead={() => setStored({ token, result: { status: "not-found" } })}
        />
      ) : (
        <>
          <h1 className="text-h3">
            {result.status === "unavailable" ? tr("unavailable.title") : t("dead.title")}
          </h1>
          <Alert tone={result.status === "unavailable" ? "error" : "warning"}>
            {result.status === "unavailable" ? tr("unavailable.text") : t("dead.text")}
          </Alert>
          <Link href="/contact" className="font-semibold underline">
            {tr("problem.cta")}
          </Link>
        </>
      )}
    </Container>
  );
}

/** The page once the link is found: `link` is replaced by every PATCH answer, which is the fresh view. */
function Found({ token, initial, onDead }: { token: string; initial: View; onDead: () => void }) {
  const t = useTranslations("recipientLink");
  const tr = useTranslations("tracking");
  const o = useTranslations("orders");
  const p = useTranslations("placeholders");
  const parcels = useTranslations("parcels");
  const [link, setLink] = useState(initial);
  const d = useTranslations("driverTracking");
  const driver = useDeliveryDriver({
    id: token,
    active: link.status === "in_transit",
    read: () => ordersPort().getRecipientLinkDriver(token),
    // SUI-06: the delivery is over, read the link again; a dead one shows as such.
    onOver: async () => {
      const result = await ordersPort().lookupRecipientLink(token);
      if (result.status === "unavailable") return false;
      if (result.status === "found") setLink(result.link);
      else onDead();
      return true;
    },
  });
  useReceiptWatch(link, {
    read: () => ordersPort().lookupRecipientLink(token),
    publish: setLink,
    onDead,
  });
  const receipts = link.cashReceipts;
  const ended = FINAL_ORDER_STATES.includes(link.status);
  // With a receipt and nothing left to pay, "nothing to pay" would repeat it.
  const showToPay = link.amountDueMillimes > 0 || receipts.length === 0;
  const driverName = driver?.state === "onTheWay" ? driver.firstName : null;
  const codes = link.parcels.filter((x) => x.deliveryCode !== null);
  // Under way only: an ended order says its sentence instead.
  const client = () =>
    link.status === "picked_up"
      ? o("client.picked_up", { count: link.parcels.length })
      : o(`client.${link.status}`, { outcome: o(`status.${link.status}`) });
  const sender = link.senderName ? t("sender", { name: link.senderName }) : "";
  return (
    <>
      <div className="flex justify-end">
        <RecipientLanguage token={token} current={link.locale} />
      </div>
      <Card tone="navy" className="flex flex-col gap-2">
        <div className="flex items-start justify-between gap-4">
          {ended ? null : (
            <p className="text-sm">
              {link.etaUtc && arrivalOf(link.etaUtc).kind !== "at"
                ? t("arrivalEndOfDay")
                : t("arrival")}
            </p>
          )}
          <span dir="ltr" className="text-sm">
            {link.trackingNumber}
          </span>
        </div>
        {ended ? (
          <>
            <EndedSummary
              as="h1"
              order={{
                status: link.status,
                parcelStatuses: link.parcels.map((parcel) => parcel.status),
                history: link.history,
              }}
            />
            {link.parcels.length > 1 ? (
              <ul className="flex flex-col gap-1 text-sm">
                {link.parcels.map((parcel) => (
                  <li key={parcel.position}>
                    {tr.rich("parcelLine", {
                      n: () => <span dir="ltr">{parcel.position}</span>,
                      status: parcels(`status.${parcel.status}`),
                    })}
                  </li>
                ))}
              </ul>
            ) : null}
          </>
        ) : (
          <h1 className="font-display text-2xl leading-tight font-bold">
            {link.etaUtc ? <ArrivalTime value={link.etaUtc} /> : p("time")}
          </h1>
        )}
        <div aria-live="polite" className="flex flex-col items-start gap-2">
          {ended ? (
            <>
              {sender ? <p className="text-sm">{sender}</p> : null}
              <OrderStatusBadge status={link.status} />
            </>
          ) : (
            <>
              <p className="text-sm">
                {driverName
                  ? d.rich("onTheWay", { name: () => <bdi>{driverName}</bdi> })
                  : client()}
                {sender ? ` ${sender}` : ""}
              </p>
              <Badge tone="info" icon="truck">
                {o(`status.${link.status}`)}
              </Badge>
            </>
          )}
        </div>
      </Card>

      <DriverBlock driver={driver} card />

      {/* Always there, so a receipt that shows by itself is announced; out of the flow while empty. */}
      <div aria-live="polite" className="empty:absolute">
        <CashReceiptCard
          audience="recipient"
          receipts={receipts}
          code={link.trackingNumber}
          note={
            ended ? t("keepCopy", { hours: RECIPIENT_LINK_AFTER_DELIVERY_MS / 3_600_000 }) : null
          }
        />
      </div>

      <RecipientRatingCard token={token} link={link} onLink={setLink} />

      {ended ? (
        <Button as={Link} href="/contact" variant="secondary">
          {t("report")}
        </Button>
      ) : null}

      {link.lastFailure ? <RecipientFailure token={token} link={link} onLink={setLink} /> : null}

      {showToPay || codes.length > 0 ? (
        <div className={cn("grid gap-3", showToPay ? "grid-cols-2" : "grid-cols-1")}>
          {showToPay ? (
            <Card className="flex flex-col gap-1">
              <p className="text-sm text-muted">{t("toPay")}</p>
              <p className="text-h4 font-bold" dir="ltr">
                {link.amountDueMillimes > 0 ? <Money millimes={link.amountDueMillimes} /> : null}
              </p>
              {link.amountDueMillimes === 0 ? (
                <p className="font-semibold">{t("nothingToPay")}</p>
              ) : null}
            </Card>
          ) : null}
          {codes.length > 0 ? (
            <Card className="flex flex-col gap-1">
              <p className="text-sm text-muted">{t("code")}</p>
              {codes.map((c) => (
                <p key={c.position} className="text-code text-h4 font-bold">
                  {codes.length > 1
                    ? t.rich("codeParcel", { n: () => <span dir="ltr">{c.position}</span> })
                    : null}{" "}
                  <span dir="ltr" data-testid="delivery-code">
                    {c.deliveryCode}
                  </span>
                </p>
              ))}
            </Card>
          ) : null}
        </div>
      ) : null}
      {codes.length > 0 ? <p className="text-sm text-muted">{t("codeNote")}</p> : null}

      <Card className="flex flex-col gap-1">
        <h2 className="text-sm text-muted">{t("address")}</h2>
        <p className="font-semibold">
          {link.address}
          {link.landmark ? `, ${link.landmark}` : ""}
        </p>
      </Card>

      {ended ? null : <RecipientShare token={token} link={link} onLink={setLink} />}

      {link.instructions ? (
        <Card className="flex flex-col gap-1">
          <h2 className="text-sm text-muted">{t("instructions")}</h2>
          <p className="whitespace-pre-line break-words" data-testid="delivery-instructions">
            {link.instructions}
          </p>
        </Card>
      ) : null}

      <Card>
        <Timeline aria-label={tr("historyLabel")}>
          {[...link.history].reverse().map((entry, index) => (
            <TimelineItem
              key={`${entry.atUtc}-${entry.status}`}
              state={index === 0 && !FINAL_ORDER_STATES.includes(entry.status) ? "current" : "done"}
            >
              <b className="font-semibold">{o(`status.${entry.status}`)}</b>
              <br />
              <span className="text-muted">
                <DateTime value={entry.atUtc} />
              </span>
            </TimelineItem>
          ))}
        </Timeline>
      </Card>
    </>
  );
}
