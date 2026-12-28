"use client";

import { useTranslations } from "next-intl";
import { Button, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { DateTime, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { dueIn, fetchQueue, type QueueAnswer, type QueueItem, type QueueQuery } from "@/lib/claims";
import { MoreFooter, usePagedList } from "../list";
import { PriorityBadge, useCategoryLabel, useNow } from "./shared";

export function QueueTable({
  answer,
  query,
  openedOn,
  onPage,
}: {
  answer: Extract<QueueAnswer, { status: "ok" }>;
  query: QueueQuery;
  /** The list of one customer (A11): under this heading, the day each claim was opened replaces the Client column. */
  openedOn?: string;
  /** One more page is on screen (A15 reads as many again on a live event). */
  onPage?: () => void;
}) {
  const t = useTranslations("backoffice.claims");
  const customers = useTranslations("backoffice.customers");
  const category = useCategoryLabel();
  const now = useNow();
  const paged = usePagedList(answer, async (client, cursor) => {
    const page = await fetchQueue(client, query, cursor);
    if (page.status === "ok") onPage?.();
    return page;
  });
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
          <THead>
            <Tr>
              <Th>{t("columns.priority")}</Th>
              <Th>{t("columns.ticket")}</Th>
              <Th>{t("columns.subject")}</Th>
              <Th>{openedOn ?? t("columns.client")}</Th>
              <Th>{t("columns.agent")}</Th>
              <Th alignEnd>{t("columns.due")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((item) => (
              <Tr
                key={item.ref}
                data-ticket={item.ref}
                tone={item.priority === "critical" ? "error" : "default"}
              >
                <Td label={t("columns.priority")}>
                  <PriorityBadge priority={item.priority} />
                </Td>
                <Td label={t("columns.ticket")}>
                  <Ltr mono>{item.ref}</Ltr>
                </Td>
                <Td label={t("columns.subject")}>
                  <span>
                    {item.category === "loss" && item.declared_value_millimes !== null
                      ? t.rich("subjectValue", {
                          category: category(item.category),
                          amount: () => <Money millimes={item.declared_value_millimes!} />,
                        })
                      : category(item.category)}
                  </span>
                </Td>
                <Td label={openedOn ?? t("columns.client")}>
                  {openedOn ? (
                    <DateTime value={item.created_at} style="date" />
                  ) : (
                    // The queue cannot tell a closed account from one that never had a name (APP-01): the wording is true for both.
                    <Name>{item.customer_name ?? customers("noName")}</Name>
                  )}
                </Td>
                <Td label={t("columns.agent")}>
                  {item.assignee ? (
                    <Name>{item.assignee.name ?? t("unnamed")}</Name>
                  ) : (
                    <span className="text-muted">{t("unassigned")}</span>
                  )}
                </Td>
                <Td alignEnd label={t("columns.due")}>
                  <DueText item={item} now={now} />
                </Td>
                <Td label={t("columns.action")}>
                  <Button
                    as={Link}
                    href={`/reclamations/${item.ref}`}
                    size="sm"
                    variant="secondary"
                    aria-label={t("openOf", { ref: item.ref })}
                  >
                    {t("openLink")}
                  </Button>
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <MoreFooter
        count={paged.items.length}
        hasMore={paged.hasMore}
        busy={paged.busy}
        failed={paged.failed}
        onMore={() => void paged.more()}
      />
    </>
  );
}

function DueText({ item, now }: { item: QueueItem; now: number }) {
  const t = useTranslations("backoffice.claims.due");
  const due = dueIn(item.answer_due_at, now);
  if (!due) return <span className="text-muted">{t("none")}</span>;
  if (due.kind === "late") return <span className="font-semibold text-danger">{t("late")}</span>;
  if (due.kind === "minutes") return <span>{t("minutes", { minutes: String(due.minutes) })}</span>;
  if (due.kind === "hours")
    return (
      <span>
        {due.minutes === 0
          ? t("hoursOnly", { hours: String(due.hours) })
          : t("hours", {
              hours: String(due.hours),
              minutes: String(due.minutes).padStart(2, "0"),
            })}
      </span>
    );
  if (due.kind === "tomorrow")
    return (
      <span>{t.rich("tomorrow", { time: () => <DateTime value={due.at} style="time" /> })}</span>
    );
  return <DateTime value={due.at} />;
}
