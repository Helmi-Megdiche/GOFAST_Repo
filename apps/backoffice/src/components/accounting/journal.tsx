"use client";

import { useTranslations } from "next-intl";
import { Ltr, Table, Td, Th, THead, Tr } from "@fastgo/ui";
import {
  ACCOUNT_PLACEHOLDER,
  fetchJournal,
  journalQuery,
  type BooksFilters,
  type JournalAnswer,
  type JournalEntry,
  type JournalQuery,
} from "@/lib/accounting-books";
import { DateOnly, Money } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { useRead } from "../orders/use-read";
import { BAND, ReadCard, SourceLabel, TotalFigures } from "./parts";

export function Journal({ filters, version }: { filters: BooksFilters; version: number }) {
  const query = journalQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchJournal(client, query),
    `accounting-journal:${version}:${JSON.stringify(query)}`,
  );
  return (
    <ReadCard answer={answer} reload={reload}>
      {(ok) => <Entries answer={ok} query={query} />}
    </ReadCard>
  );
}

function Entries({
  answer,
  query,
}: {
  answer: Extract<JournalAnswer, { status: "ok" }>;
  query: JournalQuery;
}) {
  const t = useTranslations("backoffice.accounting");
  const paged = usePagedList(answer, (client, cursor) => fetchJournal(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("emptyJournal")}</p>
      ) : (
        <Table label={t("journalCaption")} caption={t("journalCaption")} className={PHONE_BLOCK}>
          <THead className="@max-cards:sr-only">
            <Tr>
              <Th className={CELL}>{t("columns.date")}</Th>
              <Th className={CELL}>{t("columns.journal")}</Th>
              <Th className={CELL}>{t("columns.account")}</Th>
              <Th className={CELL}>{t("columns.label")}</Th>
              <Th className={CELL} alignEnd>
                {t("columns.debit")}
              </Th>
              <Th className={CELL} alignEnd>
                {t("columns.credit")}
              </Th>
            </Tr>
          </THead>
          {paged.items.map((entry) => (
            <Entry key={entry.id} entry={entry} />
          ))}
        </Table>
      )}
      <dl aria-label={t("totals.label")} className={`${BAND} border-t-2 border-line`}>
        <TotalFigures totals={answer.totals} />
      </dl>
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

// Below 480 px of width an entry is a card: day, journal and label on top, then one row for each account.
const PHONE_BLOCK = "@max-cards:block";
const CELL = "px-2.5";
const CELL_BODY = `${CELL} border-b-0 py-1.5 align-top @max-cards:block @max-cards:h-auto @max-cards:py-1`;
const AMOUNT = `${CELL_BODY} whitespace-nowrap @max-cards:order-4`;

/** One entry: its lines stay together, and the day, the journal and the label are written once. */
function Entry({ entry }: { entry: JournalEntry }) {
  const t = useTranslations("backoffice.accounting");
  const rows = entry.lines.length;
  return (
    <tbody
      data-entry={entry.id}
      className="border-t border-line first-of-type:border-t-0 @max-cards:block @max-cards:py-2 @max-cards:first-of-type:border-t-0"
    >
      {entry.lines.map((line, index) => (
        <Tr key={index} className="@max-cards:flex @max-cards:flex-wrap @max-cards:items-start">
          {index === 0 ? (
            <>
              <Td rowSpan={rows} className={`${CELL_BODY} whitespace-nowrap @max-cards:order-1`}>
                <DateOnly value={entry.day} style="mediumDate" />
              </Td>
              <Td rowSpan={rows} className={`${CELL_BODY} @max-cards:order-1`}>
                <span className="@max-cards:text-muted">{t(`journals.${entry.journal}`)}</span>
              </Td>
            </>
          ) : null}
          <Td className={`${CELL_BODY} @max-cards:order-3 @max-cards:min-w-0 @max-cards:flex-1`}>
            <span className="flex flex-col">
              <Ltr mono className="self-start">
                {line.account_code ?? ACCOUNT_PLACEHOLDER}
              </Ltr>
              <span className="text-2xs text-muted">{t(`accounts.${line.account}`)}</span>
            </span>
          </Td>
          {index === 0 ? (
            <Td rowSpan={rows} className={`${CELL_BODY} @max-cards:order-2 @max-cards:w-full`}>
              <SourceLabel source={entry.source} />
            </Td>
          ) : null}
          {(["debit", "credit"] as const).map((side) => {
            const millimes = line[`${side}_millimes`];
            return (
              <Td
                key={side}
                alignEnd
                className={`${AMOUNT} ${millimes === 0 ? "@max-cards:hidden" : ""}`}
              >
                {millimes === 0 ? null : (
                  <>
                    {/* The hidden header already names the column for assistive technology. */}
                    <span aria-hidden="true" className="block text-2xs text-muted @cards:hidden">
                      {t(`columns.${side}`)}
                    </span>
                    <Money millimes={millimes} />
                  </>
                )}
              </Td>
            );
          })}
        </Tr>
      ))}
    </tbody>
  );
}
