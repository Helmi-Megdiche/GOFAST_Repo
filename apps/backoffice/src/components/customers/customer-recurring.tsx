"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { Alert, Badge, Card, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { todayTunis } from "@/lib/dates";
import { startInstant } from "@/lib/rounds";
import {
  fetchRecurringOrders,
  lastMissed,
  lastOrdered,
  reasonKey,
  RECURRING_LIMIT,
  RECURRING_VIEWS,
  recurringState,
  recurringView,
  type RecurringOrder,
  type RecurringViewName,
} from "@/lib/recurring-orders";
import { DateOnly, DateTime, Money, Name } from "../format";
import { LINK, ViewChips } from "../merchants/shared";
import { Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** Lines of a cell: at the end of the row once the table is cards. */
const LINES = "flex flex-col items-start group-data-stacked/table:@max-[600px]:items-end";
const STATE_TONE = { active: "success", waiting: "warning", stopped: "neutral" } as const;

/** A11 "Commandes récurrentes" (CMD-11, DR03): one read for every view; staff change nothing. */
export function CustomerRecurring({
  id,
  closed,
  view,
  onView,
}: {
  id: string;
  /** A closed customer: the worker places nothing more, so none is shown as running. */
  closed: boolean;
  view: RecurringViewName;
  onView: (view: RecurringViewName) => void;
}) {
  const t = useTranslations("backoffice.client.recurring");
  const retry = useTranslations("backoffice.client");
  const { answer, reload } = useRead(
    (client) => fetchRecurringOrders(client, id),
    `recurring orders of ${id}`,
    ["order.status"],
  );
  const shown = answer?.status === "ok" ? recurringView(answer.items, view, closed) : [];
  return (
    <>
      <p className="text-muted">{t("note")}</p>
      <ViewChips
        label={t("viewsLabel")}
        views={RECURRING_VIEWS}
        current={view}
        text={(v) => t(`views.${v}`)}
        onPick={onView}
      />
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={retry("retry")} onRetry={reload} />
      ) : (
        <>
          {answer.items.length >= RECURRING_LIMIT ? (
            <Alert tone="info">{t("onlyLatest")}</Alert>
          ) : null}
          <Card flush className="flex min-w-0 flex-col">
            {shown.length === 0 ? (
              <p className="p-5 text-muted">{t(`empty.${view}`)}</p>
            ) : (
              <RecurringTable items={shown} closed={closed} />
            )}
          </Card>
        </>
      )}
    </>
  );
}

function RecurringTable({ items, closed }: { items: RecurringOrder[]; closed: boolean }) {
  const t = useTranslations("backoffice.client.recurring");
  return (
    <Table label={t("caption")} caption={t("caption")} stacked>
      <THead>
        <Tr>
          <Th>{t("source")}</Th>
          <Th>{t("rhythm")}</Th>
          <Th>{t("next")}</Th>
          <Th>{t("last")}</Th>
          <Th alignEnd>{t("price")}</Th>
          <Th>{t("state")}</Th>
        </Tr>
      </THead>
      <TBody>
        {items.map((item) => (
          <Row key={item.id} item={item} customerClosed={closed} />
        ))}
      </TBody>
    </Table>
  );
}

/** A day of the coming weeks and its time in Tunis. */
function DayAt({ at }: { at: string }) {
  return (
    <span className={`${LINES} whitespace-nowrap`}>
      <DateTime value={at} style="weekdayDate" />
      <DateTime value={at} style="time" />
    </span>
  );
}

/** A pickup time of day (HH:MM, Africa/Tunis) as the language writes it. */
function Time({ value }: { value: string }) {
  return <DateTime value={startInstant(todayTunis(), value)} style="time" />;
}

/** A day with no order and why, in words for staff. */
function DayReason({ reason, children }: { reason: string | null; children: ReactNode }) {
  const t = useTranslations("backoffice.client.recurring");
  return (
    <span className={`${LINES} text-sm`}>
      <span className="font-semibold">{children}</span>
      <span>{t(`reasons.${reasonKey(reason ?? "")}`)}</span>
    </span>
  );
}

function Row({ item, customerClosed }: { item: RecurringOrder; customerClosed: boolean }) {
  const t = useTranslations("backoffice.client.recurring");
  const weekdays = useTranslations("recurring.weekdays");
  const window = useTranslations("recurring");
  const separator = useTranslations("backoffice.rounds.recurring")("separator");
  const closed = useTranslations("account");
  const state = recurringState(item, customerClosed);
  const last = lastOrdered(item);
  const missed = lastMissed(item);
  return (
    <Tr data-recurring={item.id}>
      <Td label={t("source")}>
        <span className={LINES}>
          <Link href={`/commandes/${item.source_order_id}`} className={`whitespace-nowrap ${LINK}`}>
            <Ltr mono>{item.tracking_number}</Ltr>
          </Link>
          <span className="break-words">
            <Name>{item.recipient_name || closed("closedName")}</Name>
          </span>
        </span>
      </Td>
      <Td label={t("rhythm")}>
        <span className={LINES}>
          <span>{item.weekdays.map((day) => weekdays(String(day) as "1")).join(separator)}</span>
          <span className="text-muted">
            {window.rich("window", {
              start: () => <Time value={item.pickup_start} />,
              end: () => <Time value={item.pickup_end} />,
            })}
          </span>
        </span>
      </Td>
      <Td label={t("next")}>
        {item.next_day && state !== "stopped" ? <DayAt at={item.next_day.start_at} /> : "–"}
      </Td>
      <Td label={t("last")}>
        {typeof last === "string" ? (
          <span className="text-muted">{t(last === "none" ? "noneYet" : "noneRecently")}</span>
        ) : (
          <span className={LINES}>
            {last.order_id ? (
              <Link href={`/commandes/${last.order_id}`} className={`whitespace-nowrap ${LINK}`}>
                <Ltr mono>{last.tracking_number}</Ltr>
              </Link>
            ) : null}
            <DateOnly value={last.day} />
          </span>
        )}
      </Td>
      <Td alignEnd label={t("price")} className="whitespace-nowrap">
        <Money millimes={item.agreed_total_millimes} />
      </Td>
      <Td label={t("state")}>
        <span className={`${LINES} gap-1`}>
          <Badge tone={STATE_TONE[state]}>{t(`status.${state}`)}</Badge>
          {item.stopped_at ? (
            <span className="text-sm text-muted">
              {t.rich("stoppedOn", {
                date: () => <DateTime value={item.stopped_at!} style="date" />,
              })}
            </span>
          ) : null}
          {state === "stopped" ? null : (
            <>
              {item.waiting.map((day) => (
                <DayReason key={day.day} reason={day.reason}>
                  <DateTime value={day.start_at} style="weekdayDate" />
                </DayReason>
              ))}
              {missed ? (
                <DayReason reason={missed.reason}>
                  {t.rich("missed", {
                    date: () => <DateTime value={missed.start_at} style="weekdayDate" />,
                  })}
                </DayReason>
              ) : null}
            </>
          )}
        </span>
      </Td>
    </Tr>
  );
}
