"use client";

import { useTranslations } from "next-intl";
import { formatPhone, hasReportDelay, tunisTimeToUtc, type BackofficeRole } from "@fastgo/domain";
import { Icon, KeyValue, Ltr } from "@fastgo/ui";
import { DateOnly, DateTime, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { dateOnlyToInstant } from "@/lib/dates";
import { canActOnClaims, canReadOrderFile, reportLine, type Ticket } from "@/lib/claims";
import { LINK } from "../merchants/shared";
import { TicketQuotes } from "../quotes/ticket-quotes";
import { FileTile } from "./file-tile";
import { ProofButton } from "./proof-dialog";
import { SideCard } from "./shared";

function Phone({ phone }: { phone: string }) {
  return (
    <a href={`tel:${phone}`} className={LINK}>
      <Ltr>{formatPhone(phone) || phone}</Ltr>
    </a>
  );
}

export function ClientCard({ customer }: { customer: NonNullable<Ticket["customer"]> }) {
  const t = useTranslations("backoffice.claims");
  const customers = useTranslations("backoffice.customers");
  return (
    <SideCard title={t("client.title")}>
      <KeyValue
        items={[
          { term: t("client.name"), value: <Name>{customer.name ?? customers("noName")}</Name> },
          ...(customer.phone
            ? [{ term: t("client.phone"), value: <Phone phone={customer.phone} /> }]
            : []),
          { term: t("client.language"), value: t(`client.languages.${customer.locale}`) },
        ]}
      />
    </SideCard>
  );
}

export function ContactCard({
  ticketRef,
  contact,
  onChanged,
}: {
  ticketRef: string;
  contact: NonNullable<Ticket["contact"]>;
  onChanged: () => void;
}) {
  const t = useTranslations("backoffice.claims.contact");
  // FE-06: what the visitor chose in the website's form, in the form's own words.
  const types = useTranslations("backoffice.claims.contact.types");
  const file = contact.file;
  return (
    <SideCard title={t("title")}>
      <KeyValue
        items={[
          { term: t("request"), value: types(contact.request_type) },
          { term: t("name"), value: <Name>{contact.name}</Name> },
          { term: t("phone"), value: <Phone phone={contact.phone} /> },
          {
            term: t("email"),
            value: (
              <a href={`mailto:${contact.email}`} className={`${LINK} break-all`}>
                <Ltr>{contact.email}</Ltr>
              </a>
            ),
          },
          {
            term: t("tracking"),
            value: contact.tracking_code ? <Ltr mono>{contact.tracking_code}</Ltr> : t("none"),
          },
        ]}
      />
      {!file ? null : file.state === "infected" ? (
        <p className="flex items-start gap-1.5 text-sm text-danger">
          <Icon name="warn" size="sm" className="shrink-0" />
          <span>{t("infected")}</span>
        </p>
      ) : (
        <div className="flex min-w-0 flex-col gap-1.5">
          <p className="text-sm text-muted">{t("attached")}</p>
          <FileTile
            ticketRef={ticketRef}
            file={file}
            onOpened={file.state === "unscanned" ? onChanged : undefined}
          />
          {file.state === "unscanned" ? (
            <p className="text-xs text-muted">{t("unscanned")}</p>
          ) : null}
        </div>
      )}
      {contact.request_type === "quote" ? <TicketQuotes ticketRef={ticketRef} /> : null}
    </SideCard>
  );
}

/** R801: the stated finding, a Tunis day with its hour when it was given. */
function FoundAt({ date, time }: { date: string; time: string | null }) {
  return time ? (
    <DateTime value={tunisTimeToUtc(Date.parse(dateOnlyToInstant(date)), 0, time)} />
  ) : (
    <DateOnly value={date} />
  );
}

export function OrderCard({
  ticket,
  order,
  role,
}: {
  ticket: Ticket;
  order: NonNullable<Ticket["order"]>;
  role: BackofficeRole;
}) {
  const t = useTranslations("backoffice.claims.order");
  const report = reportLine(ticket);
  // R801: the delay of the order (ZA4), not today's setting.
  const hours = ticket.report_delay_hours;
  const code = <Ltr mono>{order.code}</Ltr>;
  return (
    <SideCard title={t("title")}>
      <KeyValue
        items={[
          {
            term: t("code"),
            value: canReadOrderFile(role) ? (
              <Link href={`/commandes/${order.id}`} className={LINK}>
                {code}
              </Link>
            ) : (
              code
            ),
          },
          {
            term: t("driver"),
            value: order.driver_name ? <Name>{order.driver_name}</Name> : t("noDriver"),
          },
          {
            term: t("declared"),
            value:
              order.declared_value_millimes === null ? (
                t("notDeclared")
              ) : (
                <Money millimes={order.declared_value_millimes} />
              ),
          },
          // Beside the finding, which is the customer's word: staff see how long after the delivery it is.
          ...(order.delivered_at
            ? [{ term: t("deliveredOn"), value: <DateTime value={order.delivered_at} /> }]
            : []),
          ...(ticket.found_on || hasReportDelay(ticket.category)
            ? [
                {
                  term: t("foundOn"),
                  value: ticket.found_on ? (
                    <FoundAt date={ticket.found_on} time={ticket.found_time} />
                  ) : (
                    t("foundNotGiven")
                  ),
                },
              ]
            : []),
          ...(report
            ? [
                {
                  term: t("reported"),
                  value: report === "noDate" || hours === null ? t("noDate") : t(report, { hours }),
                },
              ]
            : []),
          ...(ticket.late_reason
            ? [{ term: t("lateReason"), value: <span dir="auto">{ticket.late_reason}</span> }]
            : []),
        ]}
      />
      {canActOnClaims(role) ? <ProofButton ticketRef={ticket.ref} /> : null}
    </SideCard>
  );
}
