"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import {
  Alert,
  Badge,
  Button,
  Card,
  cn,
  Container,
  Logo,
  STATUS_HERO_TITLE,
  StatusBar,
  StatusHero,
  Timeline,
  TimelineItem,
} from "@fastgo/ui";
import { RECIPIENT_LINK_AFTER_DELIVERY_MS } from "@fastgo/domain";
import { CashReceiptCard } from "@/components/cash-receipt";
import { DateTime, Money } from "@/components/money";
import { ArrivalTime } from "@/components/arrival-time";
import { OrderStatusBadge } from "@/components/account/order-status";
import { EndedSummary } from "@/components/ended-summary";
import { Link } from "@/i18n/navigation";
import { RecipientRatingCard } from "@/components/rating/recipient-rating-card";
import { FailureReason, LastTry, RecipientFailure } from "./recipient-failure";
import { RecipientLanguage } from "./recipient-language";
import { RecipientShare } from "./recipient-share";
import { useReceiptWatch } from "./use-receipt-watch";
import { arrivalOf } from "@/lib/order/arrival";
import { comingStep, orderProgress, returningCount } from "@/lib/order/progress";
import { DriverBlock } from "@/components/map/driver-block";
import { useDeliveryDriver } from "@/components/map/use-delivery-driver";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkResult, RecipientLinkView as View } from "@/lib/data/recipient-links";
import { FINAL_ORDER_STATES, FINAL_PARCEL_STATES } from "@/lib/data/states";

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
    <>
      <LinkHeader>
        {result?.status === "found" ? (
          <RecipientLanguage token={token} current={result.link.locale} />
        ) : null}
      </LinkHeader>
      <Container className="flex max-w-[560px]! flex-col gap-4 py-4 sm:py-6">
        {result === null ? (
          <>
            <h1 className="sr-only">{t("title")}</h1>
            <noscript>
              <p>{t("noscript")}</p>
            </noscript>
            {/* The shapes of what comes: the status card, then the amount and the code. */}
            <div className="flex h-36 items-center justify-center rounded-2xl bg-fill px-5 text-ink noscript:hidden">
              <p role="status">{tr("searching")}</p>
            </div>
            <div aria-hidden="true" className="grid grid-cols-2 gap-3 noscript:hidden">
              <div className="h-[92px] rounded-xl bg-fill" />
              <div className="h-[92px] rounded-xl bg-fill" />
            </div>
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
            <h1 className={STATUS_HERO_TITLE}>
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
    </>
  );
}

/** D1: the logo, so that a link received by SMS says who sent it, and the language of the page. */
function LinkHeader({ children }: { children?: ReactNode }) {
  return (
    <header className="border-b border-line bg-surface">
      <Container className="flex h-14 max-w-[560px]! items-center justify-between gap-3">
        <Logo variant="on-light" className="h-[26px] sm:h-[30px]" />
        {children}
      </Container>
    </header>
  );
}

const endedTone = (status: View["status"]) => (status === "delivered" ? "success" : "quiet");

/** The page once the link is found: `link` is replaced by every PATCH answer, which is the fresh view. */
function Found({ token, initial, onDead }: { token: string; initial: View; onDead: () => void }) {
  const t = useTranslations("recipientLink");
  const tr = useTranslations("tracking");
  const o = useTranslations("orders");
  const parcels = useTranslations("parcels");
  const [link, setLink] = useState(initial);
  const d = useTranslations("driverTracking");
  const driver = useDeliveryDriver({
    id: token,
    active:
      link.status === "in_transit" &&
      returningCount(link.parcels.map((parcel) => parcel.status)) === 0,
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
  // R501: a parcel whose last try failed does not come any more. While another one is still on its way, that one is the news.
  const dead = link.parcels.filter((x) => x.noTryLeft);
  const open = link.parcels.filter(
    (x) => !x.noTryLeft && x.status !== "returning" && !FINAL_PARCEL_STATES.includes(x.status),
  );
  const nobodyComes = dead.length > 0 && open.length === 0;
  const othersCome =
    dead.length > 0 && open.length > 0 && open.every((x) => x.status !== "delivery_failed");
  const failure = othersCome ? null : link.lastFailure;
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
  const sentence = driverName
    ? d.rich("onTheWay", { name: () => <bdi>{driverName}</bdi> })
    : ended
      ? null
      : client();
  const statuses = link.parcels.map((parcel) => parcel.status);
  const returning = ended ? 0 : returningCount(statuses);
  const pickupFailed = link.status === "pickup_failed";
  const progress = failure || returning || pickupFailed ? null : orderProgress(link.status);
  const coming = comingStep(
    link.status,
    link.parcels.map((parcel) => (parcel.noTryLeft ? "returning" : parcel.status)),
  );
  // Each parcel by its state, once one sentence does not hold for them all.
  const each =
    statuses.length > 1 &&
    (ended || statuses.some((status) => status !== statuses[0])) &&
    link.status !== "canceled";
  const sender = link.senderName ? t("sender", { name: link.senderName }) : "";
  return (
    <>
      <StatusHero
        // What changes while the page is open is read out: the state, the time, the reason.
        aria-live="polite"
        tone={
          failure || pickupFailed
            ? "warning"
            : ended
              ? endedTone(link.status)
              : returning
                ? "quiet"
                : "way"
        }
        code={link.trackingNumber}
        label={
          failure ? (
            <Badge tone="warning" icon="warn">
              {parcels("status.delivery_failed")}
            </Badge>
          ) : returning ? (
            <Badge>{parcels("status.returning")}</Badge>
          ) : ended || pickupFailed ? (
            <OrderStatusBadge status={link.status} />
          ) : link.etaUtc ? (
            link.etaFromUtc || arrivalOf(link.etaUtc).kind !== "at" ? (
              t("arrivalEndOfDay")
            ) : (
              t("arrival")
            )
          ) : null
        }
        title={
          failure ? (
            <h1 className={STATUS_HERO_TITLE}>{t("failure.title")}</h1>
          ) : ended ? (
            <EndedSummary
              as="h1"
              order={{
                status: link.status,
                parcelStatuses: link.parcels.map((parcel) => parcel.status),
                history: link.history,
              }}
            />
          ) : (
            // No arrival time yet: the sentence of the status is the answer.
            <h1 className={STATUS_HERO_TITLE}>
              {returning ? (
                o("client.returning", { count: returning })
              ) : link.etaUtc && !pickupFailed ? (
                <ArrivalTime value={link.etaUtc} from={link.etaFromUtc} />
              ) : (
                sentence
              )}
            </h1>
          )
        }
      >
        {each ? (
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
        <p className="text-sm empty:hidden">
          {failure ? (
            <FailureReason failure={failure} />
          ) : progress && link.etaUtc ? (
            sentence
          ) : null}
          {sender ? ` ${sender}` : ""}
        </p>
        {progress ? (
          <StatusBar
            percent={progress.percent}
            steps={progress.steps.map((step) => ({ ...step, label: o(`status.${step.key}`) }))}
          />
        ) : null}
      </StatusHero>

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
        <Button
          as={Link}
          // FE-06: the form opens as a claim on this parcel. The number only, never the link's token.
          href={{ pathname: "/contact", query: { type: "reclamation", n: link.trackingNumber } }}
          variant="secondary"
        >
          {t("report")}
        </Button>
      ) : null}

      {dead.length > 0 ? <LastTry parcels={link.parcels} /> : null}
      {failure && (dead.length === 0 || link.slotOffer || link.chosenSlot) ? (
        <RecipientFailure token={token} link={link} onLink={setLink} />
      ) : null}

      {showToPay || codes.length > 0 ? (
        <div
          className={cn(
            "grid gap-3",
            showToPay && codes.length > 0 ? "grid-cols-2" : "grid-cols-1",
          )}
        >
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
            <Card tone="orange" className="flex flex-col gap-1">
              <p className="text-sm">{t("code")}</p>
              {codes.map((c) => (
                <p key={c.position} className="flex flex-col">
                  {codes.length > 1 ? (
                    <span className="text-sm whitespace-nowrap">
                      {t.rich("codeParcel", { n: () => <span dir="ltr">{c.position}</span> })}
                    </span>
                  ) : null}
                  {/* Only the code is large and monospace: never the words, Arabic ones above all. */}
                  <span
                    dir="ltr"
                    data-testid="delivery-code"
                    className="self-start text-code text-h4 font-bold tracking-[0.2em]"
                  >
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
          {/* Its own direction: an Arabic page would move the number of a French address to its end. */}
          <bdi>
            {link.address}
            {link.landmark ? `, ${link.landmark}` : ""}
          </bdi>
        </p>
      </Card>

      {ended || returning || nobodyComes ? null : (
        <RecipientShare token={token} link={link} onLink={setLink} />
      )}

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
          {coming === null ? null : (
            <TimelineItem state="todo" className="text-muted">
              {o(`status.${coming}`)}
            </TimelineItem>
          )}
        </Timeline>
      </Card>
    </>
  );
}
