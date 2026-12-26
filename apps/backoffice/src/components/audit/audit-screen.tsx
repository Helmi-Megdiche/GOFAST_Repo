"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Card, PageHeader } from "@fastgo/ui";
import {
  auditQuery,
  auditSearch,
  canReadAudit,
  fetchAudit,
  parseAuditFilters,
  periodProblem,
  type AuditFilterState,
} from "@/lib/audit";
import { todayTunis } from "@/lib/dates";
import { useRole } from "../merchants/shared";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { EntriesTable } from "./entries-table";
import { ExportButton } from "./export-button";
import { Filters } from "./filters";
import { IntegrityCard } from "./integrity-card";
import { useAddressFilters } from "../use-address-filters";

/** A32 (DR35, R805, T49): the audit log, read only. */
export function AuditScreen() {
  const role = useRole();
  return role && canReadAudit(role) ? <Audit /> : <ForbiddenPage />;
}

function Audit() {
  const t = useTranslations("backoffice.audit");
  const params = useSearchParams();
  const [today] = useState(() => todayTunis());
  const [filters, move] = useAddressFilters(
    parseAuditFilters(new URLSearchParams(params.toString()), today),
    (next: AuditFilterState) => auditSearch(next, today),
  );
  const problem = periodProblem(filters.from, filters.to);
  // A date being typed passes through other valid dates: they are not pages to go back to.
  const go = (next: AuditFilterState, typing = false) => move(next, typing ? "replace" : "push");
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
        actions={
          // Keyed on the filters: an export of filters that were left saves no file.
          <ExportButton
            key={JSON.stringify(filters)}
            filters={filters}
            disabled={problem !== null}
          />
        }
      />
      <IntegrityCard />
      <Filters filters={filters} today={today} problem={problem} onChange={go} />
      {problem ? null : <Entries filters={filters} />}
    </>
  );
}

function Entries({ filters }: { filters: AuditFilterState }) {
  const t = useTranslations("backoffice.audit");
  const query = auditQuery(filters);
  const { answer, reload } = useRead(
    (client) => fetchAudit(client, query),
    `audit:${JSON.stringify(query)}`,
  );
  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <Card flush className="flex min-w-0 flex-col">
      {answer === null ? (
        <div className="p-5">
          <Loading>{t("loading")}</Loading>
        </div>
      ) : answer.status !== "ok" ? (
        <div className="p-5">
          <ReadError
            message={t(answer.status === "rejected" ? "rejected" : "error")}
            retry={t("retry")}
            onRetry={reload}
          />
        </div>
      ) : (
        <EntriesTable answer={answer} query={query} />
      )}
    </Card>
  );
}
