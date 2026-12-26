"use client";

import { useRef, useState, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { rightOf } from "@fastgo/domain";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Button, Card, KpiTile } from "@fastgo/ui";
import { DateOnly, DateTime } from "../format";
import { useRole } from "../merchants/shared";
import { saveCsv, saveFile } from "../save-file";
import { useSession } from "../session";
import { useMounted } from "../use-mounted";
import { createFileClient } from "@/lib/claim-files";
import { dateOnlyToInstant } from "@/lib/dates";
import { fetchReportPdf, reportPdfRequest, type ReportPdfRequest } from "@/lib/report-pdf";
import { reportFile, withoutMarks, type ReportTables } from "@/lib/report-tables";

const XLSX_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/**
 * The period and the time of the answer on screen (not those of the fields), and the files for the DR32 "G" roles. Every file is built from
 * the report on screen, never a new read: the PDF is laid out by the API from the tables sent to it.
 */
export function ReportHeader({
  report,
  name,
  csv,
  fileName,
  tables,
  note = "",
}: {
  report: { from: string; to: string; generated_at: string };
  name: ReportPdfRequest["report"];
  csv: () => string;
  /** The name of the CSV file; the others take their own extension. */
  fileName: string;
  tables: () => ReportTables;
  /** What the figures count, as on screen. */
  note?: string;
}) {
  const t = useTranslations("backoffice.reports");
  const role = useRole();
  const locale = useLocale() as Locale;
  const { reload: reloadSession } = useSession();
  const [client] = useState(() => createFileClient());
  const [busy, setBusy] = useState<"xlsx" | "pdf" | null>(null);
  const [failed, setFailed] = useState(false);
  // A ref, not the state: two clicks in the same tick must not make two files.
  const running = useRef(false);
  // Another period or report replaces this header: a file that is ready afterwards is of figures that were left.
  const mounted = useMounted();

  const run = async (kind: "xlsx" | "pdf", make: () => Promise<void>) => {
    if (running.current) return;
    running.current = true;
    setBusy(kind);
    setFailed(false);
    try {
      await make();
    } catch {
      if (mounted.current) setFailed(true);
    } finally {
      running.current = false;
      if (mounted.current) setBusy(null);
    }
  };

  const excel = () =>
    run("xlsx", async () => {
      // Loaded only when asked for.
      const { xlsxFile } = await import("@/lib/xlsx");
      if (!mounted.current) return;
      const day = (date: string) => formatDate(dateOnlyToInstant(date), locale);
      const heading = [
        t(`${name}.title`),
        t.markup("heading", { start: () => day(report.from), end: () => day(report.to) }),
        t.markup("readAt", { time: () => formatDate(report.generated_at, locale, "dateTime") }),
      ].map(withoutMarks);
      const bytes = xlsxFile({ heading, tables: tables(), rightToLeft: locale === "ar" });
      saveFile(new Blob([bytes], { type: XLSX_TYPE }), reportFile(fileName, "xlsx"));
    });

  const pdf = () =>
    run("pdf", async () => {
      const body = reportPdfRequest(name, locale, report, tables(), note);
      const answer = await fetchReportPdf(client, body);
      if (!mounted.current) return;
      if (answer.status === "ok") saveFile(answer.blob, reportFile(fileName, "pdf"));
      else if (answer.status === "unauthorized") reloadSession();
      else setFailed(true);
    });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1">
          <h3 className="text-h4">
            {t.rich("heading", {
              start: () => <DateOnly value={report.from} />,
              end: () => <DateOnly value={report.to} />,
            })}
          </h3>
          <p className="text-sm text-muted">
            {t.rich("readAt", { time: () => <DateTime value={report.generated_at} /> })}
          </p>
        </div>
        {role && rightOf(role, "DR32") === "G" ? (
          <div className="flex w-full gap-2 sm:w-auto">
            <Button
              variant="secondary"
              className="flex-1 sm:flex-none"
              aria-label={t("exportExcel")}
              aria-disabled={busy !== null}
              aria-busy={busy === "xlsx"}
              onClick={excel}
            >
              {t("files.excel")}
            </Button>
            <Button
              variant="secondary"
              className="flex-1 sm:flex-none"
              aria-label={t("exportPdf")}
              aria-disabled={busy !== null}
              aria-busy={busy === "pdf"}
              onClick={pdf}
            >
              {t("files.pdf")}
            </Button>
            <Button
              variant="secondary"
              className="flex-1 sm:flex-none"
              aria-label={t("export")}
              onClick={() => saveCsv(csv(), fileName)}
            >
              {t("files.csv")}
            </Button>
          </div>
        ) : null}
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-danger">
          {t("files.failed")}
        </p>
      ) : null}
    </div>
  );
}

/** Zones or drivers shown before "show all". */
export const LINES_SHOWN = 10;

// The first cell of a line: the heading of its block once the rows stack.
export const LINE_CELL =
  "font-semibold wrap-anywhere group-data-stacked/table:@max-[600px]:justify-start group-data-stacked/table:@max-[600px]:bg-fill-subtle group-data-stacked/table:@max-[600px]:text-start";

export function ShowAll({ onClick }: { onClick: () => void }) {
  const t = useTranslations("backoffice.reports");
  return (
    <div className="border-t border-line p-3">
      <Button size="sm" variant="secondary" onClick={onClick}>
        {t("showAll")}
      </Button>
    </div>
  );
}

export function ReportCard({
  id,
  title,
  level: Heading = "h4",
  children,
}: {
  id: string;
  title: string;
  /** The heading level of the title on its page. */
  level?: "h2" | "h4";
  children: ReactNode;
}) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <Heading id={id} className="border-b border-line px-5 py-3.5 text-h4 max-sm:px-3">
        {title}
      </Heading>
      {children}
    </Card>
  );
}

export function Tile({
  id,
  label,
  value,
  detail,
}: {
  id: string;
  label: string;
  value: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <div data-tile={id} className="grid">
      <KpiTile label={label} value={value} detail={detail} />
    </div>
  );
}
