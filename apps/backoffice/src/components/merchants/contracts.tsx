"use client";

import { useEffect, useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import type { Locale } from "@fastgo/i18n";
import {
  Alert,
  Button,
  Checkbox,
  Dialog,
  Field,
  Icon,
  Input,
  Ltr,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
} from "@fastgo/ui";
import { DateTime, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import type { ListAnswer } from "@/lib/answers";
import {
  approveContract,
  createContract,
  fetchContracts,
  parseContractForm,
  searchCompanies,
  type Company,
  type Contract,
  type ContractQuery,
  type MerchantRefusal,
} from "@/lib/merchants";
import { MoreFooter, usePagedList } from "../list";
import { useSession } from "../session";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { ContractStatusBadge, HIDE_EMPTY, LINK, useMerchantStep } from "./shared";

/** The contracts of a page of GET /v1/contracts (A25, and the "Conditions" of one company on A11). */
export function ContractTable({
  answer,
  query,
  showCompany,
  onApprove,
  onLimit,
}: {
  answer: Extract<ListAnswer<Contract>, { status: "ok" }>;
  query: ContractQuery;
  showCompany: boolean;
  /** Given to a role that approves (DR16): the draft rows offer "Valider". */
  onApprove?: (contract: Contract) => void;
  /** Given to admin (R211): the approved rows offer a new credit ceiling. */
  onLimit?: (contract: Contract) => void;
}) {
  const t = useTranslations("backoffice.contracts");
  const paged = usePagedList(answer, (client, cursor) => fetchContracts(client, query, cursor));
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked>
          <THead>
            <Tr>
              {showCompany ? <Th>{t("columns.company")}</Th> : null}
              <Th alignEnd={showCompany}>{t("columns.limit")}</Th>
              <Th>{t("columns.terms")}</Th>
              <Th>{t("columns.cod")}</Th>
              <Th>{t("columns.status")}</Th>
              <Th>{t("columns.prepared")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((contract) => (
              <Tr key={contract.id} data-contract={contract.id}>
                {showCompany ? (
                  <Td label={t("columns.company")}>
                    <Link href={`/clients/${contract.company_id}`} className={LINK}>
                      <Name>{contract.company_name}</Name>
                    </Link>
                  </Td>
                ) : null}
                <Td alignEnd={showCompany} label={t("columns.limit")}>
                  <Money millimes={contract.credit_limit_millimes} />
                </Td>
                <Td label={t("columns.terms")}>
                  <span>
                    {t.rich("days", {
                      count: contract.payment_terms_days,
                      n: (chunks) => <Ltr>{chunks}</Ltr>,
                    })}
                  </span>
                </Td>
                <Td label={t("columns.cod")}>
                  <span className="flex flex-col">
                    {t("weekly")}
                    {contract.cod_offsets_overdue ? (
                      <span className="text-2xs text-muted">{t("offsets")}</span>
                    ) : null}
                  </span>
                </Td>
                <Td label={t("columns.status")}>
                  <ContractStatusBadge status={contract.status} />
                </Td>
                <Td label={t("columns.prepared")}>
                  <DateTime value={contract.created_at} style="date" />
                </Td>
                <Td
                  label={
                    (onApprove && contract.status === "draft") ||
                    (onLimit && contract.status === "approved")
                      ? t("columns.action")
                      : undefined
                  }
                  className={HIDE_EMPTY}
                >
                  {onApprove && contract.status === "draft" ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      data-focus={`approve:${contract.id}`}
                      aria-label={t("approve.actionOf", { company: contract.company_name })}
                      onClick={() => onApprove(contract)}
                    >
                      {t("approve.action")}
                    </Button>
                  ) : onLimit && contract.status === "approved" ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      data-focus={`limit:${contract.id}`}
                      aria-label={t("limit.actionOf", { company: contract.company_name })}
                      onClick={() => onLimit(contract)}
                    >
                      {t("limit.action")}
                    </Button>
                  ) : null}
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

/**
 * The second step of a contract (R104, DR16). It stays mounted outside the list, so a cut keeps its key for the retry. `onClose(approved,
 * stale)`: `stale` after a refusal or a cut, as the list behind may be out of date.
 */
export function ApproveDialog({
  contract,
  onClose,
}: {
  contract: Contract | null;
  onClose: (approved: boolean, stale: boolean) => void;
}) {
  const t = useTranslations("backoffice.contracts");
  const { busy, error, setError, run } = useMerchantStep<Contract>();
  const close = (approved: boolean) => {
    const stale = error !== null;
    setError(null);
    onClose(approved, stale);
  };
  async function confirm(id: string) {
    const done = await run(id, (client, key) => approveContract(client, id, key));
    if (done) close(true);
  }
  return (
    <Dialog
      open={contract !== null}
      onClose={() => {
        if (contract) close(false);
      }}
      locked={busy}
      title={t("approve.title")}
      actions={
        <>
          <Button type="submit" variant="ghost" autoFocus disabled={busy}>
            {t("approve.cancel")}
          </Button>
          <Button
            onClick={() => contract && void confirm(contract.id)}
            disabled={busy}
            aria-busy={busy}
          >
            {busy ? t("approve.sending") : t("approve.confirm")}
          </Button>
        </>
      }
    >
      {contract ? (
        <div className="flex flex-col gap-3 text-start">
          <p>{t.rich("approve.text", { company: () => <Name>{contract.company_name}</Name> })}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-ink">
            <dt>{t("columns.limit")}</dt>
            <dd>
              <Money millimes={contract.credit_limit_millimes} />
            </dd>
            <dt>{t("columns.terms")}</dt>
            <dd>
              {t.rich("days", {
                count: contract.payment_terms_days,
                n: (chunks) => <Ltr>{chunks}</Ltr>,
              })}
            </dd>
            <dt>{t("columns.cod")}</dt>
            <dd>{t("weekly")}</dd>
            <dt>{t("approve.offsets")}</dt>
            <dd>{t(contract.cod_offsets_overdue ? "approve.offsetsYes" : "approve.offsetsNo")}</dd>
          </dl>
          {error ? <Alert tone="error">{error}</Alert> : null}
        </div>
      ) : null}
    </Dialog>
  );
}

type Search = { for: string; answer: ListAnswer<Company> };

/** The active company of a new contract, picked by typing: the answer of an older text is dropped. The results are plain buttons. */
export function CompanyPicker({
  value,
  onPick,
  error,
  optional = false,
  onText,
}: {
  value: Pick<Company, "legal_name"> | null;
  /** In a form where a company may be left out: Enter in the search does not send that form. */
  optional?: boolean;
  /** What is typed, so a form can refuse a company that is typed and not picked. */
  onText?: (text: string) => void;
  onPick: (company: Company | null) => void;
  error?: string;
}) {
  const t = useTranslations("backoffice.contracts.create");
  const { client } = useSession();
  const [text, setText] = useState("");
  const [search, setSearch] = useState<Search | null>(null);
  const q = text.trim();
  useEffect(() => {
    if (value || q === "") return;
    let live = true;
    const timer = setTimeout(() => {
      void searchCompanies(client, q).then((answer) => {
        if (live) setSearch({ for: q, answer });
      });
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [client, q, value]);
  if (value)
    return (
      <div className="flex flex-col items-start gap-1">
        <span className="text-xs font-medium text-ink">{t("company")}</span>
        <span className="text-base text-ink">
          <Name>{value.legal_name}</Name>
        </span>
        <Button size="sm" variant="ghost" onClick={() => onPick(null)}>
          {t("change")}
        </Button>
      </div>
    );
  const answer = search?.for === q ? search.answer : null;
  return (
    <div className="flex flex-col gap-2">
      <Field label={t("company")} hint={t("companyHint")} error={error} required={!optional}>
        <Input
          autoComplete="off"
          maxLength={100}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            onText?.(e.target.value);
          }}
          onKeyDown={
            optional
              ? (e) => {
                  if (e.key === "Enter") e.preventDefault();
                }
              : undefined
          }
        />
      </Field>
      <div aria-live="polite">
        {q === "" ? null : answer === null ? (
          <p>{t("searching")}</p>
        ) : answer.status !== "ok" ? (
          <p className="text-danger">{t("searchError")}</p>
        ) : answer.items.length === 0 ? (
          <p>{t("noResult")}</p>
        ) : (
          <ul aria-label={t("results")} className="flex flex-col gap-1">
            {answer.items.map((company) => (
              <li key={company.id}>
                <Button size="sm" variant="ghost" fullWidth onClick={() => onPick(company)}>
                  <Name>{company.legal_name}</Name>
                  {company.tax_number ? <Ltr mono>{company.tax_number}</Ltr> : null}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** "Nouveau contrat" (DR15): a draft. `company` fixes the company (A11). */
export function NewContract({
  company,
  onDone,
  onStale,
}: {
  company?: Company;
  onDone: () => void;
  /** Closed after a lost answer: the contract may be in the list. */
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.contracts.create");
  const locale = useLocale() as Locale;
  const refusals = useTranslations("backoffice.merchantErrors");
  const step = useCreateStepWith<Contract, MerchantRefusal>((refusal) => refusals(refusal));
  const { busy, error, setError, run } = step;
  const send = useId();
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<Company | null>(null);
  const [limit, setLimit] = useState("");
  const [terms, setTerms] = useState("");
  const [offsets, setOffsets] = useState(false);
  const [problem, setProblem] = useState({ company: false, limit: false, terms: false });
  const chosen = company ?? picked;
  const reset = () => {
    setPicked(null);
    setLimit("");
    setTerms("");
    setOffsets(false);
  };
  const close = () => {
    setOpen(false);
    setError(null);
    setProblem({ company: false, limit: false, terms: false });
    if (!step.unsure) return;
    // What was typed may be a contract already: the next form is new.
    step.setUnsure(false);
    reset();
    onStale();
  };
  async function submit() {
    const form = parseContractForm(limit, terms, locale);
    setProblem({
      company: !chosen,
      limit: !form.ok && form.limit,
      terms: !form.ok && form.terms,
    });
    if (!form.ok || !chosen) return;
    const body = {
      company_id: chosen.id,
      credit_limit_millimes: form.creditLimit,
      payment_terms_days: form.terms,
      cod_cycle: "weekly" as const,
      cod_offsets_overdue: offsets,
    };
    const done = await run(JSON.stringify(body), (client, key) =>
      createContract(client, body, key),
    );
    if (!done) return;
    reset();
    close();
    onDone();
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Icon name="plus" size="sm" />
        {t("action")}
      </Button>
      <Dialog
        open={open}
        onClose={close}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={busy}>
              {t("cancel")}
            </Button>
            <Button id={send} onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : t("submit")}
            </Button>
          </>
        }
      >
        {open ? (
          <StepFields step={step} send={send} className="flex flex-col gap-4 text-start">
            {company ? (
              <p className="text-base text-ink">
                <Name>{company.legal_name}</Name>
              </p>
            ) : (
              <CompanyPicker
                value={picked}
                onPick={setPicked}
                error={problem.company ? t("companyMissing") : undefined}
              />
            )}
            <Field
              label={t("limit")}
              required
              error={problem.limit ? t("limitInvalid") : undefined}
            >
              <Input
                dir="ltr"
                inputMode="decimal"
                autoComplete="off"
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
              />
            </Field>
            <Field
              label={t("terms")}
              required
              error={problem.terms ? t("termsInvalid") : undefined}
            >
              <Input
                dir="ltr"
                inputMode="numeric"
                autoComplete="off"
                value={terms}
                onChange={(e) => setTerms(e.target.value)}
              />
            </Field>
            <p>
              <span className="block text-xs font-medium text-ink">{t("cycle")}</span>
              {t("cycleText")}
            </p>
            <Checkbox
              label={t("offsets")}
              checked={offsets}
              onChange={(e) => setOffsets(e.target.checked)}
            />
            {error ? <Alert tone="error">{error}</Alert> : null}
          </StepFields>
        ) : null}
      </Dialog>
    </>
  );
}
