"use client";

import { useEffect, useRef, useState } from "react";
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
import { Link, usePathname, useRouter } from "@/i18n/navigation";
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
import { createDebounce } from "@/lib/debounce";
import { canApproveContract, canReadCompany, canReadContracts } from "@/lib/merchants";
import { Money, Name, ltrNumber } from "../format";
import { MoreFooter, usePagedList } from "../list";
import { HIDE_EMPTY, LINK, ViewChips, useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { NewCustomer } from "./customer-form-dialog";

const SEARCH_DEBOUNCE_MS = 300;
const SEARCH_MAX_WAIT_MS = 2000;

/** A10 (BO-10, DR12). The address holds the chip (`vue`) and the search (`q`). */
export function CustomersScreen() {
  const role = useRole();
  return role && canReadCompany(role) ? <Customers role={role} /> : <ForbiddenPage />;
}

function Customers({ role }: { role: BackofficeRole }) {
  const t = useTranslations("backoffice.customers");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const filters = parseCustomerFilters(new URLSearchParams(params.toString()), role);
  const query = customerQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchCustomerRecords(client, query),
    `customers ${JSON.stringify(query)}`,
  );
  // The numbers on the chips stay while the next list loads.
  const [counts, setCounts] = useState<CustomerRecordCounts | null>(null);
  if (answer?.status === "ok" && answer.counts && answer.counts !== counts)
    setCounts(answer.counts);

  // The field follows the address when it changes from elsewhere (back, a link), not when the field itself wrote it.
  const [text, setText] = useState(filters.q);
  const [seen, setSeen] = useState(filters.q);
  const [written, setWritten] = useState(filters.q);
  if (filters.q !== seen) {
    setSeen(filters.q);
    if (filters.q !== written) {
      setText(filters.q);
      setWritten(filters.q);
    }
  }
  const go = (view: CustomerView, typed: string, how: "push" | "replace") => {
    const q = typed.trim();
    setWritten(q);
    const search = customerFiltersToSearch({ view, q });
    router[how](search ? `${pathname}?${search}` : pathname, { scroll: false });
  };
  const latest = useRef({ view: filters.view, text, go });
  useEffect(() => {
    latest.current = { view: filters.view, text, go };
  });
  const debounce = useRef<ReturnType<typeof createDebounce> | null>(null);
  useEffect(() => {
    const d = createDebounce(
      () => latest.current.go(latest.current.view, latest.current.text, "replace"),
      SEARCH_DEBOUNCE_MS,
      SEARCH_MAX_WAIT_MS,
    );
    debounce.current = d;
    return () => d.cancel();
  }, []);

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
      <PageHeader title={t("title")} actions={canEditCustomers(role) ? <NewCustomer /> : null} />
      <div className="flex flex-col gap-3">
        <ViewChips
          label={t("viewsLabel")}
          views={viewsFor(role)}
          current={filters.view}
          text={viewText}
          onPick={(view) => {
            debounce.current?.cancel();
            go(view, text, "push");
          }}
        />
        <Field label={t("search")} hint={t("searchHint")} className="max-w-md">
          <Input
            type="search"
            value={text}
            maxLength={SEARCH_MAX}
            autoComplete="off"
            onChange={(e) => {
              setText(e.target.value);
              debounce.current?.call();
            }}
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
        <Table label={t("caption")} caption={t("caption")} stacked>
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
