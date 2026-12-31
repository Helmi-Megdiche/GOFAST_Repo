"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDateParts, type Locale } from "@fastgo/i18n";
import { Badge, Button, Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import type { ListAnswer } from "@/lib/answers";
import { changeOf, elementRef, fetchAudit, type AuditEvent, type AuditQuery } from "@/lib/audit";
import { DateTime, Name } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { EntryDialog } from "./entry-dialog";
import { Entries, useAuditText } from "./text";

export function EntriesTable({
  answer,
  query,
}: {
  answer: Extract<ListAnswer<AuditEvent>, { status: "ok" }>;
  query: AuditQuery;
}) {
  const t = useTranslations("backoffice.audit");
  const text = useAuditText();
  const locale = useLocale() as Locale;
  const paged = usePagedList(answer, (client, cursor) => fetchAudit(client, query, cursor));
  const [shown, setShown] = useState<{ event: AuditEvent; open: boolean } | null>(null);
  const dateOf = (at: string) =>
    formatDateParts(at, locale, "dateTime")
      .map((p) => p.text)
      .join("");
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
          <THead>
            <Tr>
              <Th>{t("columns.date")}</Th>
              <Th>{t("columns.user")}</Th>
              <Th>{t("columns.action")}</Th>
              <Th>{t("columns.element")}</Th>
              <Th>{t("columns.before")}</Th>
              <Th>{t("columns.after")}</Th>
              <Th>
                <span className="sr-only">{t("columns.details")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((event) => {
              const change = changeOf(event.details, event.names);
              const ref = elementRef(event);
              return (
                <Tr key={event.id} data-entry={event.id} tone={event.intact ? "default" : "error"}>
                  <Td label={t("columns.date")}>
                    <span className="flex flex-col items-start gap-1">
                      <DateTime value={event.at} />
                      {event.intact ? null : <Badge tone="danger">{t("altered")}</Badge>}
                    </span>
                  </Td>
                  <Td label={t("columns.user")}>
                    <span className="flex flex-col">
                      <span className="whitespace-nowrap">
                        <Name>{text.user(event)}</Name>
                      </span>
                      {event.actor_role ? (
                        <span className="text-2xs text-muted">{text.role(event.actor_role)}</span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.action")} className="break-words">
                    <Code text={text.action(event.action)} code={event.action} />
                  </Td>
                  <Td label={t("columns.element")}>
                    <span className="flex min-w-0 flex-col break-words">
                      <Code text={text.entity(event.entity)} code={event.entity} />
                      {ref ? (
                        <span className="text-2xs text-muted">
                          <Name>{text.reference(ref)}</Name>
                        </span>
                      ) : null}
                    </span>
                  </Td>
                  <Td label={t("columns.before")}>
                    {change ? <Entries entries={change.before} /> : <NoChange />}
                  </Td>
                  <Td label={t("columns.after")}>
                    {change ? <Entries entries={change.after} /> : <NoChange />}
                  </Td>
                  <Td label={t("columns.details")}>
                    <Button
                      size="sm"
                      variant="secondary"
                      aria-label={t("detailsOf", {
                        action: text.action(event.action),
                        date: dateOf(event.at),
                      })}
                      onClick={() => setShown({ event, open: true })}
                    >
                      {t("detailsAction")}
                    </Button>
                  </Td>
                </Tr>
              );
            })}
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
      {shown ? (
        <EntryDialog
          event={shown.event}
          open={shown.open}
          onClose={() => setShown((s) => s && { ...s, open: false })}
        />
      ) : null}
    </>
  );
}

/** A label, or the code itself left to right when the catalog does not know it. */
function Code({ text, code }: { text: string; code: string }) {
  return text === code ? <Ltr mono>{code}</Ltr> : <span>{text}</span>;
}

function NoChange() {
  const t = useTranslations("backoffice.audit");
  return (
    <span className="relative">
      <span aria-hidden="true">–</span>
      <span className="sr-only">{t("noChange")}</span>
    </span>
  );
}
