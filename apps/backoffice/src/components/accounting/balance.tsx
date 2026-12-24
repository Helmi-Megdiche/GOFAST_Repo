"use client";

import { useTranslations } from "next-intl";
import { Ltr, Table, TBody, Td, Th, THead, Tr } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  ACCOUNT_PLACEHOLDER,
  balanceQuery,
  booksSearch,
  fetchBalance,
  type BooksFilters,
  type LedgerBalance,
  type TrialBalance,
} from "@/lib/accounting-books";
import { Money } from "../format";
import { useRead } from "../orders/use-read";
import { Balance, ReadCard } from "./parts";

/** The trial balance of the period: every account of the ledger, and the totals of each side. */
export function TrialBalanceTable({
  filters,
  today,
  version,
}: {
  filters: BooksFilters;
  today: string;
  version: number;
}) {
  const query = balanceQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchBalance(client, query),
    `accounting-balance:${version}:${JSON.stringify(query)}`,
  );
  return (
    <ReadCard answer={answer} reload={reload}>
      {(ok) => <Accounts balance={ok.balance} filters={filters} today={today} />}
    </ReadCard>
  );
}

const CELL = "px-2.5";
// On a card, a figure that is empty takes no line.
const HIDDEN_ON_CARD = "group-data-stacked/table:@max-[600px]:hidden";

/** A balance of zero is on no side: it is written quietly. */
function Standing({ balance }: { balance: LedgerBalance }) {
  return balance.amount_millimes === 0 ? (
    <span className="text-muted">
      <Money millimes={0} />
    </span>
  ) : (
    <Balance balance={balance} />
  );
}

function Accounts({
  balance,
  filters,
  today,
}: {
  balance: TrialBalance;
  filters: BooksFilters;
  today: string;
}) {
  const t = useTranslations("backoffice.accounting");
  const headers = ["opening", "debit", "credit", "closing"] as const;
  return (
    <Table label={t("balanceCaption")} caption={t("balanceCaption")} stacked>
      <THead>
        <Tr>
          {/* The names keep the room the figures leave. */}
          <Th className={`${CELL} w-full`}>{t("columns.account")}</Th>
          {headers.map((column) => (
            <Th key={column} className={CELL} alignEnd>
              {t(`columns.${column}`)}
            </Th>
          ))}
        </Tr>
      </THead>
      <TBody>
        {balance.items.map((line) => (
          <Tr key={line.account}>
            <Td
              className={`${CELL} group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start`}
            >
              <span className="flex flex-col items-start">
                <Ltr mono>{line.account_code ?? ACCOUNT_PLACEHOLDER}</Ltr>
                <Link
                  href={`/comptabilite?${booksSearch({ ...filters, tab: "ledger", account: line.account }, today)}`}
                  scroll={false}
                  className="text-orange-dark underline"
                >
                  {t(`accounts.${line.account}`)}
                </Link>
              </span>
            </Td>
            <Td className={CELL} alignEnd label={t("columns.opening")}>
              <Standing balance={line.opening} />
            </Td>
            {(["debit", "credit"] as const).map((side) => {
              const millimes = line[`${side}_millimes`];
              return (
                <Td
                  key={side}
                  alignEnd
                  className={`${CELL} whitespace-nowrap ${millimes === 0 ? HIDDEN_ON_CARD : ""}`}
                  label={t(`columns.${side}`)}
                >
                  {millimes === 0 ? null : <Money millimes={millimes} />}
                </Td>
              );
            })}
            <Td className={CELL} alignEnd label={t("columns.closing")}>
              <Standing balance={line.closing} />
            </Td>
          </Tr>
        ))}
      </TBody>
      <TBody className="border-t-2 border-line">
        <Tr className="font-semibold">
          <Th
            scope="row"
            className={`${CELL} border-b-0 bg-surface align-top text-sm text-ink group-data-stacked/table:@max-[600px]:block group-data-stacked/table:@max-[600px]:text-start`}
          >
            {t("balanceTotal")}
          </Th>
          {headers.map((column) => (
            <Td
              key={column}
              className={`${CELL} align-top`}
              alignEnd
              label={t(`columns.${column}`)}
            >
              <span className="flex flex-col items-end">
                {column === "debit" || column === "credit" ? (
                  <span className="whitespace-nowrap">
                    <Money millimes={balance.movements[`${column}_millimes`]} />
                  </span>
                ) : (
                  (["debit", "credit"] as const).map((side) => (
                    <Balance
                      key={side}
                      balance={{ side, amount_millimes: balance[column][`${side}_millimes`] }}
                    />
                  ))
                )}
              </span>
            </Td>
          ))}
        </Tr>
      </TBody>
    </Table>
  );
}
