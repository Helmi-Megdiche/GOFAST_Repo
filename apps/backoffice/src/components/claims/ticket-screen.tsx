"use client";

import { useRef } from "react";
import { useTranslations } from "next-intl";
import { Card, Icon, Ltr, PageHeader } from "@fastgo/ui";
import { DateTime } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { canActOnClaims, canReadClaims, fetchTicket, type Ticket } from "@/lib/claims";
import { sameId } from "@/lib/live";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ActionsCard } from "./actions-card";
import { Composer } from "./composer";
import { CreditCard } from "./credit-card";
import { ClientCard, ContactCard, OrderCard } from "./info-cards";
import { StateBadge, useCategoryLabel } from "./shared";
import { Thread } from "./thread";

/** A16 (BO-12, DR21, R801-R804): one claim, its messages and what can be done about it. */
export function TicketScreen({ id }: { id: string }) {
  const role = useRole();
  return role && canReadClaims(role) ? <Claim id={id} /> : <ForbiddenPage />;
}

function Claim({ id }: { id: string }) {
  const t = useTranslations("backoffice.claims");
  // `refresh` and a `claim.changed` of this claim keep it on screen while it is read again, so a typed answer is never lost.
  const { answer, reload, refresh } = useRead(
    (client) => fetchTicket(client, id),
    `claim ${id}`,
    ["claim.changed"],
    (_, data) => sameId(data.ticket_ref, id),
  );
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const back = (
    <Link
      href="/reclamations"
      className="inline-flex items-center gap-2 self-start text-sm font-semibold text-orange-dark"
    >
      <Icon name="al" size="sm" />
      {t("back")}
    </Link>
  );
  if (answer === null)
    return (
      <>
        {back}
        <Loading>{t("loading")}</Loading>
      </>
    );
  if (answer.status === "notFound")
    return (
      <>
        {back}
        <PageHeader title={t("notFoundTitle")} />
        <Card>
          <p>{t("notFoundText")}</p>
        </Card>
      </>
    );
  if (answer.status !== "ok")
    return (
      <>
        {back}
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      </>
    );
  return (
    <>
      {back}
      <Loaded
        ticket={answer.item}
        onChanged={async () => {
          const read = await refresh();
          return read?.status === "ok" ? read.item : null;
        }}
      />
    </>
  );
}

function Loaded({
  ticket,
  onChanged,
}: {
  ticket: Ticket;
  onChanged: () => Promise<Ticket | null>;
}) {
  const t = useTranslations("backoffice.claims");
  const category = useCategoryLabel();
  const role = useRole();
  const title = useRef<HTMLHeadingElement>(null);
  if (!role) return null;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
      <Card className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <h1 ref={title} tabIndex={-1} className="text-d3">
              {category(ticket.category)}
            </h1>
            <p className="text-sm text-muted">
              {t.rich("opened", {
                ref: () => <Ltr mono>{ticket.ref}</Ltr>,
                date: () => <DateTime value={ticket.created_at} />,
              })}
            </p>
          </div>
          <StateBadge state={ticket.state} />
        </div>
        <Thread ticketRef={ticket.ref} messages={ticket.messages} />
        {canActOnClaims(role) ? (
          <Composer
            ticket={ticket}
            onChanged={onChanged}
            onCleared={() => title.current?.focus()}
          />
        ) : null}
      </Card>
      <div className="flex min-w-0 flex-col gap-5">
        <ActionsCard ticket={ticket} role={role} onChanged={onChanged} />
        {ticket.customer ? <ClientCard customer={ticket.customer} /> : null}
        {ticket.contact ? (
          <ContactCard ticketRef={ticket.ref} contact={ticket.contact} onChanged={onChanged} />
        ) : null}
        {ticket.order ? <OrderCard ticket={ticket} order={ticket.order} role={role} /> : null}
        {ticket.credit ? (
          <CreditCard ticket={ticket} credit={ticket.credit} role={role} onChanged={onChanged} />
        ) : null}
      </div>
    </div>
  );
}
