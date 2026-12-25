"use client";

import { useTranslations } from "next-intl";
import { Button, Icon, Ltr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { canPrepareQuote, canReadQuotes, fetchQuotes } from "@/lib/merchant-quotes";
import { LINK, useRole } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { QuoteBadges } from "./shared";

/** GES-10: on a quote request, the quotes already made for it. A role that reads no quote sees nothing and calls nothing. */
export function TicketQuotes({ ticketRef }: { ticketRef: string }) {
  const role = useRole();
  return role && canReadQuotes(role) ? (
    <Quotes ticketRef={ticketRef} prepares={canPrepareQuote(role)} />
  ) : null;
}

function Quotes({ ticketRef, prepares }: { ticketRef: string; prepares: boolean }) {
  const t = useTranslations("backoffice.quotes");
  const { answer, reload } = useRead(
    (client) => fetchQuotes(client, { ticket_ref: ticketRef }),
    `ticket-quotes:${ticketRef}`,
  );
  return (
    <div className="flex min-w-0 flex-col items-start gap-2 border-t border-line pt-3">
      <h3 className="text-sm font-semibold text-ink">{t("ticket.title")}</h3>
      {answer === null ? (
        <Loading>{t("list.loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("list.error")} retry={t("retry")} onRetry={reload} />
      ) : answer.items.length === 0 ? (
        <p className="text-sm text-muted">{t("ticket.none")}</p>
      ) : (
        <ul className="flex flex-col gap-2">
          {answer.items.map((quote) => (
            <li key={quote.id} className="flex flex-wrap items-center gap-2 text-sm">
              <Link href={`/contrats/devis/${quote.id}`} className={LINK}>
                <Ltr mono>{quote.number}</Ltr>
              </Link>
              <QuoteBadges quote={quote} />
            </li>
          ))}
        </ul>
      )}
      {prepares ? (
        <Button as={Link} size="sm" href={`/contrats/devis/nouveau?demande=${ticketRef}`}>
          <Icon name="plus" size="sm" />
          {t("ticket.prepare")}
        </Button>
      ) : null}
    </div>
  );
}
