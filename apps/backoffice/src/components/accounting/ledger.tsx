"use client";

import { useTranslations } from "next-intl";
import { Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import {
  fetchLedger,
  ledgerQuery,
  type BooksFilters,
  type LedgerAnswer,
  type LedgerQuery,
} from "@/lib/accounting-books";
import { DateOnly, Money } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { useRead } from "../orders/use-read";
import { BAND, Balance, Figure, ReadCard, SourceLabel, TotalFigures } from "./parts";

export function Ledger({ filters }: { filters: BooksFilters }) {
  const query = ledgerQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchLedger(client, query),
    `accounting-ledger:${JSON.stringify(query)}`,
  );
  return (
    <ReadCard answer={answer} reload={reload}>
      {(ok) => <Lines answer={ok} query={query} />}
    </ReadCard>
  );
}

const CELL = "px-2.5";

function Lines({
  answer,
  query,
}: {
  answer: Extract<LedgerAnswer, { status: "ok" }>;
  query: LedgerQuery;
}) {
  const t = useTranslations("backoffice.accounting");
  const paged = usePagedList(answer, (client, cursor) => fetchLedger(client, query, cursor));
  return (
    <>
      <dl className={`${BAND} border-b border-line`}>
        <Figure label={t("opening")}>
          <Balance balance={answer.opening} />
        </Figure>
      </dl>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("emptyLedger")}</p>
      ) : (
        <Table label={t("ledgerCaption")} caption={t("ledgerCaption")} stacked>
          <THead>
            <Tr>
              <Th className={CELL}>{t("columns.date")}</Th>
              <Th className={CELL}>{t("columns.label")}</Th>
              <Th className={CELL} alignEnd>
                {t("columns.debit")}
              </Th>
              <Th className={CELL} alignEnd>
                {t("columns.credit")}
              </Th>
              <Th className={CELL} alignEnd>
                {t("columns.balance")}
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((line, index) => (
              // An entry can have two lines on one account.
              <Tr key={`${line.entry_id}:${index}`}>
                {/* The journal sits under the day, so the six figures fit beside the export at 1440 px. */}
                <Td className={`${CELL} whitespace-nowrap`} label={t("columns.date")}>
                  <span className="flex flex-col group-data-stacked/table:@max-[600px]:items-end">
                    <DateOnly value={line.day} style="mediumDate" />
                    <span className="text-2xs text-muted">{t(`journals.${line.journal}`)}</span>
                  </span>
                </Td>
                <Td className={CELL} label={t("columns.label")}>
                  <SourceLabel source={line.source} />
                </Td>
                {(["debit", "credit"] as const).map((side) => (
                  <Td
                    key={side}
                    alignEnd
                    className={`${CELL} whitespace-nowrap ${
                      line[`${side}_millimes`] === 0
                        ? "group-data-stacked/table:@max-[600px]:hidden"
                        : ""
                    }`}
                    label={t(`columns.${side}`)}
                  >
                    {line[`${side}_millimes`] === 0 ? null : (
                      <Money millimes={line[`${side}_millimes`]} />
                    )}
                  </Td>
                ))}
                <Td className={CELL} alignEnd label={t("columns.balance")}>
                  <Balance balance={line.balance} />
                </Td>
              </Tr>
            ))}
          </TBody>
        </Table>
      )}
      <dl aria-label={t("totals.label")} className={`${BAND} border-t-2 border-line`}>
        <TotalFigures totals={answer.totals} />
        <Figure label={t("closing")}>
          <Balance balance={answer.closing} />
        </Figure>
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
