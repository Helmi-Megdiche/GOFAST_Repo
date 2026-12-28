"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import type { BackofficeRole } from "@fastgo/domain";
import {
  Badge,
  Button,
  Card,
  Field,
  Input,
  Ltr,
  PageHeader,
  Table,
  TBody,
  Td,
  Th,
  THead,
  Tr,
  type BadgeTone,
} from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import {
  SEARCH_MAX,
  canEditCustomers,
  customerBadge,
  customerFiltersToSearch,
  customerQuery,
  customerType,
  fetchCustomerRecords,
  parseCustomerFilters,
  returnShare,
  viewsFor,
  type CustomerBadge,
  type CustomerListAnswer,
  type CustomerQuery,
  type CustomerRecordCounts,
  type CustomerRecordSummary,
  type CustomerView,
} from "@/lib/customers";
import { canApproveContract, canReadCompany, canReadContracts } from "@/lib/merchants";
import { Money, Name, ltrNumber } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, LINK, ViewChips, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { NewCustomer } from "./customer-form-dialog";
import { useAddressFilters } from "../use-address-filters";
import { useSearchField } from "../use-search-field";

/** A10 (BO-10, DR12). The address holds the chip (`vue`) and the search (`q`). */
export function CustomersScreen() {
  const role = useRole();
  return role && canReadCompany(role) ? <Customers role={role} /> : <ForbiddenPage />;
}

function Customers({ role }: { role: BackofficeRole }) {
  const t = useTranslations("backoffice.customers");
  const params = useSearchParams();
  const [filters, go] = useAddressFilters(
    parseCustomerFilters(new URLSearchParams(params.toString()), role),
    customerFiltersToSearch,
  );
  const field = useSearchField(filters.q, (q) => go({ ...filters, q }, "replace"));
  const query = customerQuery({ ...filters, q: field.settled });
  const { answer, reload } = useRead(
    (client) => fetchCustomerRecords(client, query),
    `customers ${JSON.stringify(query)}`,
  );
  // The numbers on the chips stay while the next list loads.
  const [counts, setCounts] = useState<CustomerRecordCounts | null>(null);
  if (answer?.status === "ok" && answer.counts && answer.counts !== counts)
    setCounts(answer.counts);

  // The API's 403 is the no-access page alone.
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  const viewText = (view: CustomerView) => {
    const label = t(`views.${view}`);
    if ((view !== "overdue" && view !== "to_approve") || !counts) return label;
    // In a span of its own: the chip is a flex row, which would put gaps inside the brackets.
    return <span>{t.rich("viewCount", { label, count: counts[view], n: ltrNumber })}</span>;
  };
  return (
    <>
      <PageHeader
        title={t("title")}
        actions={canEditCustomers(role) ? <NewCustomer onStale={reload} /> : null}
      />
      <div className="flex flex-col gap-3">
        <ViewChips
          label={t("viewsLabel")}
          views={viewsFor(role)}
          current={filters.view}
          text={viewText}
          onPick={(view) => {
            go({ ...filters, q: field.settle(), view });
          }}
        />
        <Field label={t("search")} hint={t("searchHint")} className="max-w-md">
          <Input
            type="search"
            value={field.text}
            maxLength={SEARCH_MAX}
            autoComplete="off"
            onChange={(e) => field.type(e.target.value)}
          />
        </Field>
      </div>
      {answer === null ? (
        <Loading>{t("loading")}</Loading>
      ) : answer.status !== "ok" ? (
        <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
      ) : (
        <Card flush className="flex flex-col">
          <CustomerTable answer={answer} query={query} role={role} />
        </Card>
      )}
    </>
  );
}

const BADGE_TONE: Record<CustomerBadge, BadgeTone> = {
  active: "success",
  nearLimit: "warning",
  limitReached: "danger",
  invoiceOverdue: "danger",
  balanceDue: "danger",
  toApprove: "neutral",
  suspended: "danger",
  closed: "neutral",
};

function CustomerTable({
  answer,
  query,
  role,
}: {
  answer: Extract<CustomerListAnswer, { status: "ok" }>;
  query: CustomerQuery;
  role: BackofficeRole;
}) {
  const t = useTranslations("backoffice.customers");
  const paged = usePagedList<CustomerRecordSummary>(answer, (client, cursor) =>
    fetchCustomerRecords(client, query, cursor),
  );
  const money = canReadContracts(role);
  return (
    <>
      {paged.items.length === 0 ? (
        <p className="p-5 text-muted">{t("empty")}</p>
      ) : (
        <Table label={t("caption")} caption={t("caption")} stacked stickyHead>
          <THead>
            <Tr>
              <Th>{t("columns.client")}</Th>
              <Th>{t("columns.type")}</Th>
              <Th alignEnd>{t("columns.orders")}</Th>
              <Th alignEnd>{t("columns.returns")}</Th>
              {money ? <Th alignEnd>{t("columns.outstanding")}</Th> : null}
              <Th>{t("columns.status")}</Th>
              <Th>
                <span className="sr-only">{t("columns.action")}</span>
              </Th>
            </Tr>
          </THead>
          <TBody>
            {paged.items.map((record) => (
              <CustomerRow key={record.id} record={record} role={role} />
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

function CustomerRow({ record, role }: { record: CustomerRecordSummary; role: BackofficeRole }) {
  const t = useTranslations("backoffice.customers");
  const name = record.name ?? t("noName");
  const share = returnShare(record.orders_30d, record.returned_30d);
  const outstanding = record.finance?.outstanding_millimes ?? null;
  const badge = customerBadge(record);
  const approve = record.finance?.contract_to_approve === true && canApproveContract(role);
  return (
    <Tr data-customer={record.id}>
      <Td label={t("columns.client")}>
        <Link href={`/clients/${record.id}`} className={`break-words ${LINK}`}>
          <Name>{name}</Name>
        </Link>
      </Td>
      <Td label={t("columns.type")}>{t(`types.${customerType(record)}`)}</Td>
      <Td alignEnd label={t("columns.orders")}>
        <Ltr>{record.orders_30d}</Ltr>
      </Td>
      <Td alignEnd label={t("columns.returns")}>
        {share === null ? "–" : <span>{t.rich("percent", { value: share, n: ltrNumber })}</span>}
      </Td>
      {canReadContracts(role) ? (
        <Td alignEnd label={t("columns.outstanding")} className="whitespace-nowrap">
          {outstanding === null ? "–" : <Money millimes={outstanding} />}
        </Td>
      ) : null}
      <Td label={t("columns.status")}>
        <Badge tone={BADGE_TONE[badge]}>{t(`badges.${badge}`)}</Badge>
      </Td>
      <Td alignEnd className={HIDE_EMPTY}>
        <Button
          as={Link}
          size="sm"
          variant={approve ? "secondary" : "ghost"}
          href={approve ? `/clients/${record.id}?onglet=conditions` : `/clients/${record.id}`}
          aria-label={t(approve ? "approveOf" : "openOf", { name })}
        >
          {t(approve ? "approve" : "open")}
        </Button>
      </Td>
    </Tr>
  );
}
