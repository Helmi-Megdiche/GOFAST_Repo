"use client";

import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Field, PageHeader, Select, Tabs } from "@fastgo/ui";
import { usePathname, useRouter } from "@/i18n/navigation";
import {
  ALERT_STATES,
  alertsQuery,
  alertsSearch,
  parseAlertFilters,
  type AlertFilters,
} from "@/lib/alerts";
import { ALERT_KINDS, type StaffAlertKind } from "@/lib/live";
import { ltrNumber } from "../format";
import { useAlertCount } from "./alert-count";
import { AlertList } from "./alert-list";

/** RA7 (BO-01, R407): the alerts of the person's role, kept until somebody handles them. The filters are in the address. */
export function AlertsScreen() {
  const t = useTranslations("backoffice.alerts");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const { count } = useAlertCount();
  const filters = parseAlertFilters(new URLSearchParams(params.toString()));
  const go = (next: AlertFilters) => {
    const search = alertsSearch(next);
    router.push(search ? `${pathname}?${search}` : pathname, { scroll: false });
  };
  const query = alertsQuery(filters);
  return (
    <>
      <PageHeader
        title={t("title")}
        subtitle={t("subtitle")}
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
      <Tabs
        label={t("tabs.label")}
        value={filters.state}
        onChange={(state) => go({ ...filters, state: state as AlertFilters["state"] })}
        items={ALERT_STATES.map((state) => ({
          value: state,
          label:
            state === "open" && count !== null
              ? t.rich("tabs.openCount", { n: () => ltrNumber(count) })
              : t(`tabs.${state}`),
          content:
            state === filters.state ? (
              <AlertList key={JSON.stringify(query)} state={state} query={query} />
            ) : null,
        }))}
      />
    </>
  );
}
