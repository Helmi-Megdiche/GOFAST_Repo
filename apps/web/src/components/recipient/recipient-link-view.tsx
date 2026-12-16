"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Card, Container, Timeline, TimelineItem } from "@fastgo/ui";
import { formatDate } from "@fastgo/i18n";
import { DateTime, Money } from "@/components/money";
import { Link } from "@/i18n/navigation";
import { ordersPort } from "@/lib/data";
import type { RecipientLinkResult, RecipientLinkView as View } from "@/lib/data/recipient-links";
import { FINAL_ORDER_STATES } from "@/lib/data/states";

const isTunisToday = (iso: string): boolean =>
  formatDate(iso, "en", "date") === formatDate(new Date(), "en", "date");

/**
 * SUI-02 (D1): what the recipient sees through the personal link of the SMS: the estimated time, the amount to pay in cash, the
 * code to give at handover and the history. "Partager ma position" and "Je ne serai pas là" come with SUI-03, not here.
 * A dead link (unknown, expired, ended) is one page that does not say why.
 */
export function RecipientLinkView({ token }: { token: string }) {
  const t = useTranslations("recipientLink");
  const tr = useTranslations("tracking");
  const o = useTranslations("orders");
  const p = useTranslations("placeholders");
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
    <Container className="flex max-w-[560px] flex-col gap-4 py-6">
      {result === null ? (
        <>
          <h1 className="text-h3">{t("title")}</h1>
          <Card className="text-muted">{tr("searching")}</Card>
        </>
      ) : result.status === "found" ? (
        <Found link={result.link} />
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

  function Found({ link }: { link: View }) {
    const codes = link.parcels.filter((x) => x.deliveryCode !== null);
    const client =
      link.status === "picked_up"
        ? o("client.picked_up", { count: link.parcels.length })
        : ["delivered", "partially_delivered", "returned", "lost"].includes(link.status)
          ? o(`client.${link.status}`, { outcome: o(`status.${link.status}`) })
          : o(`client.${link.status}`);
    return (
      <>
        <Card className="flex flex-col gap-2 bg-navy text-white">
          <div className="flex items-start justify-between gap-4">
            <p className="text-sm">{t("arrival")}</p>
            <span dir="ltr" className="text-sm">
              {link.trackingNumber}
            </span>
          </div>
          <h1 className="font-display text-2xl leading-tight font-bold">
            {link.etaUtc ? (
              <DateTime
                value={link.etaUtc}
                style={isTunisToday(link.etaUtc) ? "time" : "dateTime"}
              />
            ) : (
              p("time")
            )}
          </h1>
          <div aria-live="polite" className="flex flex-col gap-2">
            <p className="text-sm">
              {client}
              {link.senderName ? ` ${t("sender", { name: link.senderName })}` : ""}
            </p>
            <Badge tone="info" icon="truck">
              {o(`status.${link.status}`)}
            </Badge>
          </div>
        </Card>

        <div className="grid grid-cols-2 gap-3">
          <Card className="flex flex-col gap-1">
            <p className="text-sm text-muted">{t("toPay")}</p>
            <p className="text-h4 font-bold" dir="ltr">
              {link.amountDueMillimes > 0 ? <Money millimes={link.amountDueMillimes} /> : null}
            </p>
            {link.amountDueMillimes === 0 ? (
              <p className="font-semibold">{t("nothingToPay")}</p>
            ) : null}
          </Card>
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
        {codes.length > 0 ? <p className="text-sm text-muted">{t("codeNote")}</p> : null}

        <Card className="flex flex-col gap-1">
          <h2 className="text-sm text-muted">{t("address")}</h2>
          <p className="font-semibold">
            {link.address}
            {link.landmark ? `, ${link.landmark}` : ""}
          </p>
        </Card>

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
                state={
                  index === 0 && !FINAL_ORDER_STATES.includes(entry.status) ? "current" : "done"
                }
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
}
