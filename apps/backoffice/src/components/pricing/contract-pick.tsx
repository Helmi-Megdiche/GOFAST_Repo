"use client";

import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Field, Select } from "@fastgo/ui";
import { fetchContracts, type Company, type Contract } from "@/lib/merchants";
import { CompanyPicker } from "../merchants/contracts";
import { Loading } from "../orders/read-states";
import { useRead } from "../orders/use-read";

/** The contract a grid belongs to (R206): a company, then one of its contracts to approve or in force. */
export function ContractPick({
  company,
  contract,
  missing,
  onCompany,
  onContract,
}: {
  company: Company | null;
  contract: string;
  missing: boolean;
  onCompany: (company: Company | null) => void;
  onContract: (id: string) => void;
}) {
  const t = useTranslations("backoffice.pricing.form");
  const error = missing ? t("contractMissing") : undefined;
  return (
    <div className="grid items-start gap-3 sm:grid-cols-2">
      <CompanyPicker value={company} onPick={onCompany} error={company ? undefined : error} />
      {company ? (
        <Contracts
          company={company.id}
          value={contract}
          error={contract ? undefined : error}
          onChange={onContract}
        />
      ) : null}
    </div>
  );
}

function Contracts({
  company,
  value,
  error,
  onChange,
}: {
  company: string;
  value: string;
  error?: string;
  onChange: (id: string) => void;
}) {
  const t = useTranslations("backoffice.pricing.form");
  const status = useTranslations("backoffice.contracts.status");
  const locale = useLocale() as Locale;
  const { answer } = useRead(
    (client) => fetchContracts(client, { company_id: company, status: ["approved", "draft"] }),
    `grid-contracts:${company}`,
  );
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status !== "ok") return <p className="text-sm text-danger">{t("contractsError")}</p>;
  if (answer.items.length === 0) return <p className="text-sm text-ink">{t("noContract")}</p>;
  const text = (c: Contract) =>
    t("contractOption", {
      status: status(c.status),
      date: formatDate(c.created_at, locale),
    });
  return (
    <Field label={t("contract")} error={error} required>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t("contractChoose")}</option>
        {answer.items.map((c) => (
          <option key={c.id} value={c.id}>
            {text(c)}
          </option>
        ))}
      </Select>
    </Field>
  );
}
