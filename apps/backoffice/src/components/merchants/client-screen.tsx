"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import {
  Alert,
  Avatar,
  Badge,
  Button,
  Card,
  Icon,
  KpiTile,
  Ltr,
  PageHeader,
  Tabs,
  type TabItem,
} from "@fastgo/ui";
import { DateOnly, DateTime, Money, Name, ltrNumber } from "@/components/format";
import { Link } from "@/i18n/navigation";
import { canReadClaims, fetchQueue } from "@/lib/claims";
import { canReadPayouts, fetchCodBalance, fetchPayouts, nextTuesday, payoutQuery } from "@/lib/cod";
import { todayTunis } from "@/lib/dates";
import { formatNumber } from "@/lib/indicators";
import {
  canApproveContract,
  canPrepareContract,
  canReadCompany,
  canReadContracts,
  contractQuery,
  fetchContracts,
  fetchCreditBalance,
  type Company,
  type Contract,
} from "@/lib/merchants";
import {
  canEditCustomers,
  CUSTOMER_CLAIM_VIEWS,
  customerAddressToSearch,
  customerTabs,
  fetchCustomerRecord,
  parseCustomerAddress,
  type CustomerRecord,
  type CustomerTab,
} from "@/lib/customers";
import { RECURRING_VIEWS } from "@/lib/recurring-orders";
import { CustomerClaims } from "../customers/customer-claims";
import { CustomerRecurring } from "../customers/customer-recurring";
import { EditCustomer } from "../customers/customer-form-dialog";
import { CustomerInvoices } from "../customers/customer-invoices";
import { OfferConsent } from "../customers/offer-consent";
import { CustomerSuspension } from "../customers/customer-suspension";
import { CustomerOrders, CustomerPlaces } from "../customers/record-tabs";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { useAddressFilters } from "../use-address-filters";
import { ApproveDialog, ContractTable, NewContract } from "./contracts";
import { PayoutTable } from "./payout-table";
import { LINK, SectionCard, useRole } from "./shared";
import { useFocusBack } from "../use-focus-back";

/**
 * A11 (BO-10, DR12): one customer, merchant or private. The head (call, "Modifier" DR13), the key figures, then by role the tabs, in the
 * order of the mockup: orders (DR03), the recurring orders (CMD-11, DR03, not drawn), invoices (DR25) and, for the accountant, their payments
 * (DR26), claims (DR21) with the open ones counted on the tab, the addresses and people, then the contracts (DR14 to DR16) and COD payouts
 * (DR30) of a company. The tab and the view of the claims or of the recurring orders are in the address. A role reads only what it may, so none of its calls is refused.
 */
export function ClientScreen({ id }: { id: string }) {
  const role = useRole();
  return role && canReadCompany(role) ? <Client id={id} role={role} /> : <ForbiddenPage />;
}

function BackLink() {
  const t = useTranslations("backoffice.client");
  return (
    <Link href="/clients" className={`flex items-center gap-1.5 self-start text-sm ${LINK}`}>
      <Icon name="al" size="sm" className="rtl:-scale-x-100" />
      {t("back")}
    </Link>
  );
}

function Client({ id, role }: { id: string; role: BackofficeRole }) {
  const t = useTranslations("backoffice.client");
  const { answer, reload, refresh } = useRead(
    (client) => fetchCustomerRecord(client, id),
    `record ${id}`,
  );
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
  return <ClientView record={answer.item} role={role} reread={refresh} />;
}

function ClientView({
  record,
  role,
  reread,
}: {
  record: CustomerRecord;
  role: BackofficeRole;
  reread: () => void;
}) {
  const t = useTranslations("backoffice.client");
  const customers = useTranslations("backoffice.customers");
  const locale = useLocale() as Locale;
  const params = useSearchParams();
  // A step on a contract changes the outstanding too: both reads start over.
  const [round, setRound] = useState(0);
  // What the last step of the head has to say; a new step clears it.
  const [notice, setNotice] = useState<{
    tone: "success" | "warning";
    text: string;
    /** The control of the step left the page (a former member's row): the focus goes to what is said. */
    focus?: boolean;
  } | null>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice?.focus) noticeRef.current?.focus();
  }, [notice]);
  const company: Company | null =
    record.kind === "merchant"
      ? {
          id: record.id,
          legal_name: record.name ?? customers("noName"),
          tax_number: record.tax_number,
          billing_address: record.billing_address,
          status: record.status,
          created_at: record.created_at,
        }
      : null;
  const name = record.name ?? customers("noName");
  const [address, go] = useAddressFilters(
    parseCustomerAddress(new URLSearchParams(params.toString()), role, record.kind),
    customerAddressToSearch,
  );
  const current = address.tab;
  const openClaims = useOpenClaims(record.id, role, current);
  const content: Record<CustomerTab, () => ReactNode> = {
    commandes: () => <CustomerOrders id={record.id} />,
    recurrentes: () => (
      <CustomerRecurring
        id={record.id}
        closed={record.status === "closed"}
        view={RECURRING_VIEWS.find((v) => v === address.view) ?? "all"}
        onView={(view) => go({ tab: "recurrentes", view })}
      />
    ),
    factures: () => <CustomerInvoices id={record.id} role={role} />,
    reclamations: () => (
      <CustomerClaims
        id={record.id}
        view={CUSTOMER_CLAIM_VIEWS.find((v) => v === address.view) ?? "open"}
        onView={(view) => go({ tab: "reclamations", view })}
        onOpenCount={openClaims.report}
      />
    ),
    conditions: () =>
      company ? (
        <Conditions company={company} round={round} onStep={() => setRound((n) => n + 1)} />
      ) : null,
    reversements: () => <Payouts companyId={record.id} />,
    adresses: () => (
      <CustomerPlaces
        record={record}
        onOpen={() => setNotice(null)}
        onDone={() => {
          setNotice({ tone: "success", text: t("formerMembers.done"), focus: true });
          reread();
        }}
        onMoved={(text) => {
          setNotice({ tone: "warning", text, focus: true });
          reread();
        }}
        onLost={reread}
      />
    ),
  };
  const label = (tab: CustomerTab) =>
    tab === "reclamations" && openClaims.count !== null
      ? t.rich("tabs.reclamationsCounted", {
          count: formatNumber(openClaims.count, locale),
          n: ltrNumber,
        })
      : t(tab === "adresses" && company ? "tabs.adressesUsers" : `tabs.${tab}`);
  const items: TabItem[] = customerTabs(role, record.kind).map((tab) => ({
    value: tab,
    label: label(tab),
    // Only the open tab reads.
    content: tab === current ? <div className="flex flex-col gap-4">{content[tab]()}</div> : null,
  }));
  return (
    <>
      <BackLink />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <Avatar name={name} tone="orange" />
          <div className="flex min-w-0 flex-col">
            <h1 className="text-d3 break-words">
              <Name>{name}</Name>
            </h1>
            <p className="text-sm text-muted">
              {!company
                ? t("individual")
                : record.tax_number
                  ? t.rich("taxNumber", { n: () => <Ltr>{record.tax_number}</Ltr> })
                  : t("noTaxNumber")}
              <span aria-hidden="true"> · </span>
              {t.rich("since", {
                date: () => <span>{formatDate(record.created_at, locale, "month")}</span>,
              })}
            </p>
            {record.offers ? <OfferConsent offers={record.offers} /> : null}
          </div>
          {record.status === "active" && record.suspension ? (
            <Badge tone="danger">{t("suspended")}</Badge>
          ) : (
            <Badge tone={record.status === "active" ? "success" : "neutral"}>
              {t(record.status)}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {record.phone ? (
            <Button as="a" variant="ghost" href={`tel:${record.phone}`}>
              <Icon name="phone" size="sm" />
              {t("call")}
            </Button>
          ) : null}
          {canEditCustomers(role) ? (
            <EditCustomer
              record={record}
              onStale={reread}
              onSaved={(changed) => {
                setNotice(changed ? { tone: "success", text: customers("form.saved") } : null);
                if (changed) reread();
              }}
            />
          ) : null}
          <CustomerSuspension
            record={record}
            role={role}
            onOpen={() => setNotice(null)}
            onDone={(step) => {
              setNotice({
                tone: "success",
                text: t(
                  step === "suspend" ? "suspension.suspendedDone" : "suspension.reopenedDone",
                ),
              });
              reread();
            }}
            onMoved={(text) => {
              setNotice({ tone: "warning", text });
              reread();
            }}
          />
        </div>
      </div>
      {record.suspension ? (
        <Alert tone="warning">
          {/* One element: the sentence stays one line of text beside the icon. */}
          <span className="break-words whitespace-pre-line">
            {t.rich("suspension.since", {
              date: () => <DateTime value={record.suspension!.suspended_at} style="date" />,
              reason: () => <Name>{record.suspension!.reason}</Name>,
            })}
          </span>
        </Alert>
      ) : null}
      {notice ? (
        <div ref={noticeRef} tabIndex={-1}>
          <Alert tone={notice.tone}>{notice.text}</Alert>
        </div>
      ) : null}
      <section
        aria-label={t("tiles")}
        className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4"
      >
        <KpiTile label={t("orders30")} value={<Ltr>{record.orders_30d}</Ltr>} />
        {record.revenue_30d_millimes === null ? null : (
          <KpiTile
            label={t("revenue")}
            value={<Money millimes={record.revenue_30d_millimes} />}
            detail={t("revenueDetail")}
          />
        )}
        {company && canReadContracts(role) ? (
          <OutstandingTile company={company} round={round} />
        ) : null}
        {!company && record.finance ? (
          <KpiTile
            label={t("outstanding")}
            value={
              record.finance.outstanding_millimes === null ? (
                "–"
              ) : (
                <Money millimes={record.finance.outstanding_millimes} />
              )
            }
            tone={record.finance.credit_state === "overdue" ? "alert" : "default"}
            detail={t("returnBalance")}
          />
        ) : null}
        {company && canReadPayouts(role) ? <CodTile companyId={record.id} /> : null}
      </section>
      <Tabs
        items={items}
        label={t("tabsLabel")}
        value={current}
        // `items` holds these values only. Another tab starts on its default view.
        onChange={(tab) =>
          go({ tab: tab as CustomerTab, view: tab === "recurrentes" ? "all" : "open" })
        }
        className="min-w-0"
      />
    </>
  );
}

/**
 * The open claims counted on the tab: one read of a single claim, unless the claims tab is open, whose own reads give the count. A person who
 * leaves that tab before it could count gets the read then.
 */
function useOpenClaims(id: string, role: BackofficeRole, current: CustomerTab) {
  const [count, report] = useState<number | null>(null);
  const asked = canReadClaims(role) && count === null && current !== "reclamations";
  const { answer } = useRead(
    async (client) =>
      asked
        ? fetchQueue(client, { view: "open", customer_record_id: id, limit: 1 })
        : { status: "skipped" as const },
    `claim count ${id} ${asked}`,
  );
  if (count === null && answer?.status === "ok") report(answer.counts.open);
  return { count, report };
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
  const focusBack = useFocusBack(answer?.status === "ok");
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
              onStale={reload}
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
          if ((approved || stale) && approving)
            focusBack({
              opener: `[data-focus="approve:${approving.id}"]`,
              card: '[aria-labelledby="conditions-title"]',
            });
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
