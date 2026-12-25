"use client";

import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Chip, Field, Input, Ltr, PageHeader, Select } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  accountKey,
  accountNames,
  BANK_STATES,
  bankFiltersToSearch,
  bankLineQuery,
  fetchBankLines,
  fetchStatements,
  parseBankFilters,
  type BankFilters,
  type BankLineCounts,
} from "@/lib/bank-statements";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useAddressFilters } from "../use-address-filters";
import { FilesCard } from "./files-card";
import { LineList, type LineNotice } from "./line-list";

/**
 * FIN-11 (YB2, accountant only, under A21): the lines of the imported statements, by state, and the imported files. A match links a line to
 * payments already entered: nothing here creates or changes a payment.
 */
export function StatementsScreen() {
  const t = useTranslations("backoffice.bankStatements");
  const params = useSearchParams();
  const [filters, go] = useAddressFilters(
    parseBankFilters(new URLSearchParams(params.toString())),
    bankFiltersToSearch,
  );
  const [notice, setNotice] = useState<LineNotice | "removed" | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const query = bankLineQuery(filters);
  const listKey = `lines:${bankFiltersToSearch(filters)}`;
  const lines = useRead(async (client) => {
    const askedAt = performance.now();
    return { ...(await fetchBankLines(client, query)), askedAt };
  }, listKey);
  const [hidden, setHidden] = useState<ReadonlyMap<string, number>>(new Map());
  const files = useRead((client) => fetchStatements(client), "bank-statements");

  // The counts stay on the chips while the lines of another state load; other filters have other counts.
  const scope = JSON.stringify([filters.account, filters.from, filters.to]);
  const [kept, setKept] = useState<{ scope: string; counts: BankLineCounts } | null>(null);
  if (lines.answer?.status === "ok" && lines.answer.counts !== kept?.counts)
    setKept({ scope, counts: lines.answer.counts });
  const counts = kept?.scope === scope ? kept.counts : null;

  if (lines.answer?.status === "forbidden" || files.answer?.status === "forbidden")
    return <ForbiddenPage />;

  const change = (next: Partial<BankFilters>, how?: "replace") => {
    setNotice(null);
    go({ ...filters, ...next }, how);
  };
  const accounts = accountNames(files.answer?.status === "ok" ? files.answer.items : []);
  if (filters.account && !accounts.some((a) => accountKey(a) === accountKey(filters.account)))
    accounts.push(filters.account);
  const chosen = accounts.find((a) => accountKey(a) === accountKey(filters.account)) ?? "";
  const noFile = files.answer?.status === "ok" && files.answer.items.length === 0;
  const filtered = filters.account !== "" || filters.from !== "" || filters.to !== "";

  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          <>
            <Button as={Link} href="/reglements" variant="ghost">
              {t("back")}
            </Button>
            <Button as={Link} href="/reglements/releves/import">
              {t("import")}
            </Button>
          </>
        }
      />
      {notice ? <Alert tone="success">{t(`done.${notice}`)}</Alert> : null}

      <div role="group" aria-label={t("states.label")} className="flex flex-wrap gap-2">
        {BANK_STATES.map(({ state, count }) => (
          <Chip
            key={state}
            aria-pressed={filters.state === state}
            data-state={state}
            onClick={() => change({ state })}
          >
            {t(`states.${state}`)}
            {counts ? <Ltr className="font-semibold">{counts[count]}</Ltr> : null}
          </Chip>
        ))}
      </div>

      <Card flush className="flex min-w-0 flex-col">
        <div className="flex flex-wrap items-end justify-between gap-3 px-5 pt-5 pb-4">
          <h2 ref={heading} tabIndex={-1} className="text-h4">
            {t(`states.${filters.state}`)}
          </h2>
          <div className="grid w-full grid-cols-2 gap-3 sm:flex sm:w-auto">
            <Field label={t("filters.account")} className="col-span-2 sm:w-56">
              <Select value={chosen} onChange={(e) => change({ account: e.target.value })}>
                <option value="">{t("filters.allAccounts")}</option>
                {accounts.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </Select>
            </Field>
            {(["from", "to"] as const).map((field) => (
              <Field key={field} label={t(`filters.${field}`)} className="sm:w-40">
                <Input
                  type="date"
                  dir="ltr"
                  value={filters[field]}
                  onChange={(e) => change({ [field]: e.target.value }, "replace")}
                />
              </Field>
            ))}
          </div>
        </div>
        {filters.state === "toMatch" || filters.state === "outgoing" ? (
          <p className="border-t border-line px-5 py-3 text-sm text-muted">
            {filters.state === "outgoing"
              ? t("outgoingHint")
              : t.rich("noPayment", {
                  link: (chunks) => (
                    <Link href="/factures" className="font-semibold text-orange-dark underline">
                      {chunks}
                    </Link>
                  ),
                })}
          </p>
        ) : null}
        {lines.answer === null ? (
          <div className="border-t border-line p-5">
            <Loading>{t("loading")}</Loading>
          </div>
        ) : lines.answer.status !== "ok" ? (
          <div className="border-t border-line p-5">
            <ReadError message={t("error")} retry={t("retry")} onRetry={lines.reload} />
          </div>
        ) : (
          <LineList
            key={listKey}
            answer={lines.answer}
            query={query}
            empty={t(`empty.${noFile ? "none" : filtered ? "filtered" : filters.state}`)}
            heading={heading}
            hidden={hidden}
            onHide={(id, at) => setHidden((now) => new Map(now).set(id, at))}
            onDone={(next) => {
              setNotice(next);
              lines.refresh();
              files.refresh();
            }}
            onStale={() => {
              lines.refresh();
              files.refresh();
            }}
          />
        )}
      </Card>

      <FilesCard
        answer={files.answer}
        onRetry={files.reload}
        onRemoved={() => {
          setNotice("removed");
          files.reload();
          lines.reload();
        }}
      />
    </>
  );
}
