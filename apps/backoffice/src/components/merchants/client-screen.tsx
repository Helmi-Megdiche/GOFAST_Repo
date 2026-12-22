"use client";

import { useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Alert, Avatar, Badge, Card, Icon, KpiTile, Ltr, PageHeader } from "@fastgo/ui";
import { DateOnly, Money, Name } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { canReadPayouts, fetchCodBalance, fetchPayouts, nextTuesday, payoutQuery } from "@/lib/cod";
import { todayTunis } from "@/lib/dates";
import {
  canApproveContract,
  canPrepareContract,
  canReadCompany,
  canReadContracts,
  contractQuery,
  fetchCompany,
  fetchContracts,
  fetchCreditBalance,
  type Company,
  type Contract,
} from "@/lib/merchants";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { ApproveDialog, ContractTable, NewContract } from "./contracts";
import { PayoutTable } from "./payout-table";
import { LINK, useRole } from "./shared";

/**
 * A11 (BO-10, DR12): the head of a company, then, by role, its outstanding and COD (DR14, DR30), its contracts (DR14 to DR16) and its COD
 * payouts (DR30). A role reads only what it may, so none of its calls is refused. What the API does not have (orders, claims, addresses,
 * call, suspend) is not drawn.
 */
export function ClientScreen({ id }: { id: string }) {
  const role = useRole();
  return role && canReadCompany(role) ? <Client id={id} /> : <ForbiddenPage />;
}

function BackLink() {
  const t = useTranslations("backoffice.client");
  const role = useRole();
  const contracts = role !== null && canReadContracts(role);
  return (
    <Link
      href={contracts ? "/contrats" : "/clients"}
      className={`flex items-center gap-1.5 self-start text-sm ${LINK}`}
    >
      <Icon name="al" size="sm" className="rtl:-scale-x-100" />
      {t(contracts ? "backContracts" : "back")}
    </Link>
  );
}

function Client({ id }: { id: string }) {
  const t = useTranslations("backoffice.client");
  const { answer, reload } = useRead((client) => fetchCompany(client, id), `company ${id}`);
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  if (answer === null) return <Loading>{t("loading")}</Loading>;
  if (answer.status === "notFound")
    return (
      <>
        <BackLink />
        <PageHeader title={t("notFound")} />
        <Card>
          <p>{t("notFoundText")}</p>
        </Card>
      </>
    );
  if (answer.status !== "ok")
    return <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />;
  return <ClientView company={answer.item} />;
}

function ClientView({ company }: { company: Company }) {
  const t = useTranslations("backoffice.client");
  const locale = useLocale() as Locale;
  const role = useRole();
  // A step on a contract changes the outstanding too: both reads start over.
  const [round, setRound] = useState(0);
  if (!role) return null;
  return (
    <>
      <BackLink />
      <div className="flex items-center gap-3">
        <Avatar name={company.legal_name} tone="orange" />
        <div className="flex min-w-0 flex-col">
          <h1 className="text-d3 break-words">
            <Name>{company.legal_name}</Name>
          </h1>
          <p className="text-sm text-muted">
            {company.tax_number
              ? t.rich("taxNumber", { n: () => <Ltr>{company.tax_number}</Ltr> })
              : t("noTaxNumber")}
            <span aria-hidden="true"> · </span>
            {t.rich("since", {
              date: () => <span>{formatDate(company.created_at, locale, "month")}</span>,
            })}
          </p>
        </div>
        <Badge tone={company.status === "active" ? "success" : "neutral"}>
          {t(company.status)}
        </Badge>
      </div>
      {canReadContracts(role) || canReadPayouts(role) ? (
        <section aria-label={t("tiles")} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {canReadContracts(role) ? <OutstandingTile company={company} round={round} /> : null}
          {canReadPayouts(role) ? <CodTile companyId={company.id} /> : null}
        </section>
      ) : null}
      {canReadContracts(role) ? (
        <Conditions company={company} round={round} onStep={() => setRound((n) => n + 1)} />
      ) : null}
      {canReadPayouts(role) ? <Payouts companyId={company.id} /> : null}
    </>
  );
}

function OutstandingTile({ company, round }: { company: Company; round: number }) {
  const t = useTranslations("backoffice.client");
  // The API has no balance for a closed company (404): it is not asked.
  if (company.status === "closed")
    return <KpiTile label={t("outstanding")} value="–" detail={t("closedTile")} />;
  return <CreditTile key={round} companyId={company.id} />;
}

function CreditTile({ companyId }: { companyId: string }) {
  const t = useTranslations("backoffice.client");
  const { answer } = useRead(
    (client) => fetchCreditBalance(client, companyId),
    `credit ${companyId}`,
  );
  if (answer?.status !== "ok")
    return (
      <KpiTile
        label={t("outstanding")}
        value="–"
        detail={t(answer === null ? "tileLoading" : "tileError")}
      />
    );
  const balance = answer.item;
  const stopped =
    balance.account_payment === "invoiceOverdue"
      ? t("overdue")
      : balance.account_payment === "creditLimitReached"
        ? t("limitReached")
        : null;
  return (
    <KpiTile
      label={t("outstanding")}
      value={<Money millimes={balance.outstanding_millimes} />}
      tone={stopped ? "alert" : "default"}
      detail={
        <span className="flex flex-col">
          <span>
            {balance.credit_limit_millimes === null
              ? t("noContract")
              : t.rich("limit", {
                  amount: () => <Money millimes={balance.credit_limit_millimes!} />,
                })}
          </span>
          {stopped ? (
            <span className="flex items-center gap-1 font-semibold text-danger">
              <Icon name="warn" size="sm" />
              {stopped}
            </span>
          ) : null}
        </span>
      }
    />
  );
}

function CodTile({ companyId }: { companyId: string }) {
  const t = useTranslations("backoffice.client");
  const tuesday = nextTuesday(todayTunis());
  const { answer } = useRead(
    (client) => fetchCodBalance(client, { payout_on: tuesday, company_id: companyId }),
    `cod ${companyId}`,
  );
  return (
    <KpiTile
      label={t("cod")}
      value={answer?.status === "ok" ? <Money millimes={answer.item.to_prepare_millimes} /> : "–"}
      detail={
        answer?.status === "ok" ? (
          <span>{t.rich("codOn", { date: () => <DateOnly value={tuesday} /> })}</span>
        ) : (
          t(answer === null ? "tileLoading" : "tileError")
        )
      }
    />
  );
}

function SectionCard({
  id,
  title,
  actions,
  children,
}: {
  id: string;
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 pt-5 pb-3">
        <h2 id={id} className="text-h4">
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </Card>
  );
}

function Conditions({
  company,
  round,
  onStep,
}: {
  company: Company;
  round: number;
  onStep: () => void;
}) {
  const t = useTranslations("backoffice.client");
  const contracts = useTranslations("backoffice.contracts");
  const role = useRole();
  const query = contractQuery({ view: "all" }, company.id);
  const { answer, reload } = useRead(
    (client) => fetchContracts(client, query),
    `contracts ${company.id} ${round}`,
  );
  const [approving, setApproving] = useState<Contract | null>(null);
  const [notice, setNotice] = useState<"created" | "approved" | null>(null);
  if (!role) return null;
  return (
    <>
      {notice ? (
        <Alert tone="success">
          {contracts(notice === "created" ? "create.done" : "approve.done")}
        </Alert>
      ) : null}
      <SectionCard
        id="conditions-title"
        title={t("conditions")}
        actions={
          canPrepareContract(role) && company.status === "active" ? (
            <NewContract
              company={company}
              onDone={() => {
                setNotice("created");
                onStep();
              }}
            />
          ) : null
        }
      >
        {answer === null ? (
          <div className="p-5">
            <Loading>{contracts("loading")}</Loading>
          </div>
        ) : answer.status !== "ok" ? (
          <div className="p-5">
            <ReadError message={contracts("error")} retry={t("retry")} onRetry={reload} />
          </div>
        ) : (
          <ContractTable
            answer={answer}
            query={query}
            showCompany={false}
            onApprove={canApproveContract(role) ? setApproving : undefined}
          />
        )}
      </SectionCard>
      <ApproveDialog
        contract={approving}
        onClose={(approved, stale) => {
          setApproving(null);
          if (approved) setNotice("approved");
          if (approved || stale) onStep();
        }}
      />
    </>
  );
}

function Payouts({ companyId }: { companyId: string }) {
  const t = useTranslations("backoffice.client");
  const payouts = useTranslations("backoffice.payouts");
  const query = payoutQuery({ view: "all" }, companyId);
  const { answer, reload } = useRead(
    (client) => fetchPayouts(client, query),
    `payouts ${companyId}`,
  );
  return (
    <SectionCard id="payouts-title" title={t("payouts")}>
      {answer === null ? (
        <div className="p-5">
          <Loading>{payouts("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError message={payouts("error")} retry={t("retry")} onRetry={reload} />
        </div>
      ) : (
        <PayoutTable answer={answer} query={query} showMerchant={false} />
      )}
    </SectionCard>
  );
}
