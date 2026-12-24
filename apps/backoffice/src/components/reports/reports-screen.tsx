"use client";

import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useSearchParams } from "next/navigation";
import { useTranslations } from "next-intl";
import { Button, Card, Field, Input, PageHeader } from "@fastgo/ui";
import { Link, usePathname, useRouter } from "@/i18n/navigation";
import type { ApiClient } from "@/lib/api";
import { todayTunis } from "@/lib/dates";
import { fetchCustomersReport } from "@/lib/customers-report";
import { fetchDelaysReport } from "@/lib/delays-report";
import { fetchDriversReport } from "@/lib/drivers-report";
import { fetchOrdersReport } from "@/lib/orders-report";
import { PERIOD_MAX_DAYS, currentMonthPeriod, periodFault, type PeriodFault } from "@/lib/period";
import type { ReportAnswer } from "@/lib/report";
import { fetchResultsReport } from "@/lib/results-report";
import { fetchSatisfactionReport } from "@/lib/satisfaction-report";
import { ForbiddenPage, Loading, ReadError } from "../orders/read-states";
import { useRead } from "../orders/use-read";
import { CustomersView } from "./customers-view";
import { DelaysView } from "./delays-view";
import { DriversView } from "./drivers-view";
import { ReportView } from "./report-view";
import { ResultsView } from "./results-view";
import { SatisfactionView } from "./satisfaction-view";

const REPORTS = [
  { kind: "orders", pathname: "/rapports" },
  { kind: "results", pathname: "/rapports/reussite" },
  { kind: "drivers", pathname: "/rapports/livreurs" },
  { kind: "delays", pathname: "/rapports/delais" },
  { kind: "customers", pathname: "/rapports/clients" },
  { kind: "satisfaction", pathname: "/rapports/satisfaction" },
] as const;
type Kind = (typeof REPORTS)[number]["kind"];

export function OrdersReportScreen() {
  return (
    <ReportScreen
      kind="orders"
      fetch={fetchOrdersReport}
      view={(report) => <ReportView key={report.generated_at} report={report} />}
    />
  );
}

export function DriversReportScreen() {
  return (
    <ReportScreen
      kind="drivers"
      fetch={fetchDriversReport}
      view={(report) => <DriversView key={report.generated_at} report={report} />}
    />
  );
}

export function DelaysReportScreen() {
  return (
    <ReportScreen
      kind="delays"
      fetch={fetchDelaysReport}
      view={(report) => <DelaysView key={report.generated_at} report={report} />}
    />
  );
}

export function ResultsReportScreen() {
  return (
    <ReportScreen
      kind="results"
      fetch={fetchResultsReport}
      view={(report) => <ResultsView key={report.generated_at} report={report} />}
    />
  );
}

export function CustomersReportScreen() {
  return (
    <ReportScreen
      kind="customers"
      fetch={fetchCustomersReport}
      view={(report) => <CustomersView key={report.generated_at} report={report} />}
    />
  );
}

export function SatisfactionReportScreen() {
  return (
    <ReportScreen
      kind="satisfaction"
      fetch={fetchSatisfactionReport}
      view={(report) => <SatisfactionView key={report.generated_at} report={report} />}
    />
  );
}

/** A29 (BO-17, DR32, T31): the frame of the reports. The period lives in the address; the figures are those of one read. */
function ReportScreen<T>({
  kind,
  fetch,
  view,
}: {
  kind: Kind;
  fetch: (client: ApiClient, from: string, to: string) => Promise<ReportAnswer<T>>;
  view: (report: T) => ReactNode;
}) {
  const t = useTranslations("backoffice.reports");
  const nav = useTranslations("backoffice.nav.items");
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const [today] = useState(() => todayTunis());
  const defaults = currentMonthPeriod(today);
  const from = params.get("from") ?? defaults.from;
  const to = params.get("to") ?? defaults.to;
  const urlFault = periodFault(from, to);
  const key = `${from}:${to}`;
  const { answer, reload } = useRead<ReportAnswer<T>>(
    (client) =>
      urlFault ? Promise.resolve({ status: "period", fault: urlFault }) : fetch(client, from, to),
    `report:${kind}:${key}`,
  );
  // The period of the address goes to the other reports; the default one stays implicit.
  const query = Object.fromEntries(
    ["from", "to"].flatMap((name) => {
      const value = params.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
  const readFault: PeriodFault | null =
    urlFault ?? (answer?.status === "period" ? answer.fault : null);

  // The fields as typed. `fault` undefined follows the address and the API; null is cleared by an edit.
  const [draft, setDraft] = useState<{
    key: string;
    from: string;
    to: string;
    fault?: PeriodFault | null;
  }>({ key, from, to });
  // The address moved (back, a link): the fields follow it.
  if (draft.key !== key) setDraft({ key, from, to });
  const fault = draft.fault === undefined ? readFault : draft.fault;

  const fromField = useRef<HTMLInputElement>(null);
  const toField = useRef<HTMLInputElement>(null);
  const focus = (field: PeriodFault["field"]) =>
    (field === "from" ? fromField : toField).current?.focus();
  useEffect(() => {
    if (readFault) focus(readFault.field);
    // Only when the fault itself changes, not at each render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, readFault?.field, readFault?.problem]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const bad = periodFault(draft.from, draft.to);
    if (bad) {
      setDraft({ ...draft, fault: bad });
      focus(bad.field);
      return;
    }
    setDraft({ key, from: draft.from, to: draft.to });
    if (draft.from === from && draft.to === to) reload();
    else
      router.push(`${pathname}?${new URLSearchParams({ from: draft.from, to: draft.to })}`, {
        scroll: false,
      });
  };
  const errorOf = (field: PeriodFault["field"]) =>
    fault?.field === field
      ? t(`period.errors.${fault.problem}`, { max: PERIOD_MAX_DAYS })
      : undefined;

  if (answer?.status === "forbidden") return <ForbiddenPage />;
  return (
    <>
      <PageHeader title={nav("rapports")} />
      <nav aria-label={t("links")} className="mb-4 flex flex-wrap gap-2">
        {REPORTS.map((r) => (
          <Link
            key={r.kind}
            href={{ pathname: r.pathname, query }}
            aria-current={r.kind === kind ? "page" : undefined}
            className={`inline-flex h-9 items-center rounded-lg border px-3 text-sm font-semibold ${
              r.kind === kind
                ? "border-orange-dark bg-orange-light text-orange-dark"
                : "border-line text-ink"
            }`}
          >
            {t(`${r.kind}.title`)}
          </Link>
        ))}
      </nav>
      <section aria-labelledby="report-title" className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-col gap-1">
          <h2 id="report-title" className="text-h4">
            {t(`${kind}.title`)}
          </h2>
          <p className="text-sm text-muted">{t(`${kind}.subtitle`)}</p>
        </div>
        <Card>
          <form noValidate onSubmit={submit} className="flex flex-wrap items-start gap-3">
            {(["from", "to"] as const).map((end) => (
              <Field
                key={end}
                label={t(`period.${end}`)}
                error={errorOf(end)}
                className="w-full sm:w-56"
              >
                <Input
                  ref={end === "from" ? fromField : toField}
                  type="date"
                  dir="ltr"
                  value={draft[end]}
                  onChange={(e) => setDraft({ ...draft, [end]: e.target.value, fault: null })}
                />
              </Field>
            ))}
            {/* The top margin is the height of a field label, so the button lines up with the inputs. */}
            <Button type="submit" className="w-full sm:mt-[1.4rem] sm:w-auto">
              {t("period.show")}
            </Button>
          </form>
        </Card>
        {urlFault || answer?.status === "period" ? null : answer === null ? (
          <Loading>{t("loading")}</Loading>
        ) : answer.status !== "ok" ? (
          <ReadError message={t("error")} retry={t("retry")} onRetry={reload} />
        ) : (
          view(answer.report)
        )}
      </section>
    </>
  );
}
