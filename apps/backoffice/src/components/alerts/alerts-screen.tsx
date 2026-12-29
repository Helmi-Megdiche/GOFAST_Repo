"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Field, PageHeader, Select } from "@fastgo/ui";
import { ALERT_STATES, alertsQuery, alertsSearch, parseAlertFilters } from "@/lib/alerts";
import { ALERT_KINDS, type StaffAlertKind } from "@/lib/live";
import { ltrNumber } from "../format";
import { useAlertCount } from "./alert-count";
import { AlertList } from "./alert-list";
import { useAddressFilters } from "../use-address-filters";
import { ViewChips } from "../merchants/shared";

/** RA7 (BO-01, R407): the alerts of the person's role, kept until somebody handles them. The filters are in the address. */
export function AlertsScreen() {
  const t = useTranslations("backoffice.alerts");
  const params = useSearchParams();
  const { count } = useAlertCount();
  const [filters, go] = useAddressFilters(
    parseAlertFilters(new URLSearchParams(params.toString())),
    alertsSearch,
  );
  const query = alertsQuery(filters);
  // Said by the list once it has read everything.
  const [groups, setGroups] = useState<number | null>(null);
  const summary =
    count === null || count === 0
      ? t("subtitle")
      : filters.state === "open" && !filters.kind && groups !== null
        ? t("summaryGroups", { count, groups })
        : t("summary", { count });
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={summary}
        actions={
          <Field label={t("kindLabel")} className="w-full sm:w-72">
            <Select
              value={filters.kind}
              onChange={(e) => go({ ...filters, kind: e.target.value as StaffAlertKind | "" })}
            >
              <option value="">{t("allKinds")}</option>
              {ALERT_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {t(`kinds.${kind}`)}
                </option>
              ))}
            </Select>
          </Field>
        }
      />
      <ViewChips
        label={t("tabs.label")}
        views={ALERT_STATES}
        current={filters.state}
        // One element: a chip spaces its children apart, and the count is inside a sentence.
        text={(state) => (
          <span>
            {state === "open" && count !== null
              ? t.rich("tabs.openCount", { n: () => ltrNumber(count) })
              : t(`tabs.${state}`)}
          </span>
        )}
        onPick={(state) => go({ ...filters, state })}
      />
      <AlertList
        key={JSON.stringify(query)}
        state={filters.state}
        query={query}
        onGroups={setGroups}
      />
    </>
  );
}
