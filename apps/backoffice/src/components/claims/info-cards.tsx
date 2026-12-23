"use client";

import { useTranslations } from "next-intl";
import { CLAIM_REPORT_DELAY_HOURS, formatPhone, type BackofficeRole } from "@fastgo/domain";
import { Icon, KeyValue, Ltr } from "@fastgo/ui";
import { Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { canActOnClaims, canReadOrderFile, reportedWithin48h, type Ticket } from "@/lib/claims";
import { LINK } from "../merchants/shared";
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
  return (
    <SideCard title={t("client.title")}>
      <KeyValue
        items={[
          { term: t("client.name"), value: <Name>{customer.name ?? t("closedAccount")}</Name> },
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
  const file = contact.file;
  return (
    <SideCard title={t("title")}>
      <KeyValue
        items={[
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
    </SideCard>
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
  const inTime = reportedWithin48h(ticket.created_at, order.delivered_at);
  const hours = String(CLAIM_REPORT_DELAY_HOURS);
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
          {
            term: t("reported"),
            value: inTime === null ? t("notDelivered") : t(inTime ? "within" : "after", { hours }),
          },
        ]}
      />
      {inTime === false ? <p className="text-xs text-muted">{t("afterHint", { hours })}</p> : null}
      {canActOnClaims(role) ? <ProofButton ticketRef={ticket.ref} /> : null}
    </SideCard>
  );
}
