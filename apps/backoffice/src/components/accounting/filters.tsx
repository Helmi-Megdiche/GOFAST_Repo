"use client";

import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import { LEDGER_ACCOUNTS, LEDGER_ACCOUNT_CODES, LEDGER_JOURNALS } from "@fastgo/domain";
import { Field, Select } from "@fastgo/ui";
import { ACCOUNT_PLACEHOLDER, type BooksFilters } from "@/lib/accounting-books";
import { PERIOD_MAX_DAYS, type PeriodFault } from "@/lib/period";
import { DateInput } from "../audit/filters";

type Change = (filters: BooksFilters, typing?: boolean) => void;

/** The days of both tabs. */
export function PeriodFilter({
  filters,
  today,
  fault,
  onChange,
}: {
  filters: BooksFilters;
  today: string;
  fault: PeriodFault | null;
  onChange: Change;
}) {
  const t = useTranslations("backoffice.accounting");
  return (
    <div role="group" aria-label={t("period")} className="grid max-w-md grid-cols-2 gap-3">
      {(["from", "to"] as const).map((end) => (
        <Field
          key={end}
          label={t(`export.${end}`)}
          error={
            fault?.field === end
              ? t(`export.errors.${fault.problem}`, { max: PERIOD_MAX_DAYS })
              : undefined
          }
        >
          <DateInput
            dir="ltr"
            max={end === "from" ? today : undefined}
            value={filters[end]}
            onCommit={(day) => onChange({ ...filters, [end]: day }, true)}
          />
        </Field>
      ))}
    </div>
  );
}

export function JournalFilter({ filters, onChange }: { filters: BooksFilters; onChange: Change }) {
  const t = useTranslations("backoffice.accounting");
  return (
    <Field label={t("journalLabel")} className="max-w-xs">
      <Select
        value={filters.journal}
        onChange={(e) =>
          onChange({ ...filters, journal: e.target.value as BooksFilters["journal"] })
        }
      >
        <option value="">{t("allJournals")}</option>
        {LEDGER_JOURNALS.map((journal) => (
          <option key={journal} value={journal}>
            {t(`journals.${journal}`)}
          </option>
        ))}
      </Select>
    </Field>
  );
}

export function AccountFilter({ filters, onChange }: { filters: BooksFilters; onChange: Change }) {
  const t = useTranslations("backoffice.accounting");
  const locale = useLocale() as Locale;
  // An option holds text only: the number is isolated by hand, so its brackets stay in place in Arabic.
  const isolated = (code: string) => (locale === "ar" ? `\u2066${code}\u2069` : code);
  return (
    <Field label={t("accountLabel")} className="max-w-sm">
      <Select
        value={filters.account}
        onChange={(e) =>
          onChange({ ...filters, account: e.target.value as BooksFilters["account"] })
        }
      >
        {LEDGER_ACCOUNTS.map((account) => (
          <option key={account} value={account}>
            {t("accountOption", {
              code: isolated(LEDGER_ACCOUNT_CODES[account] ?? ACCOUNT_PLACEHOLDER),
              name: t(`accounts.${account}`),
            })}
          </option>
        ))}
      </Select>
    </Field>
  );
}
