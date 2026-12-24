"use client";

import type { ReactNode } from "react";
import { useTranslations } from "next-intl";
import { rightOf } from "@fastgo/domain";
import { Button, Card, KpiTile } from "@fastgo/ui";
import { DateOnly, DateTime } from "../format";
import { useRole } from "../merchants/shared";
import { saveFile } from "../save-file";

/** The period and the time of the answer on screen (not those of the fields), and the export for the DR32 "G" roles. */
export function ReportHeader({
  report,
  csv,
  fileName,
}: {
  report: { from: string; to: string; generated_at: string };
  /** Built from the report on screen, never a new call. */
  csv: () => string;
  fileName: string;
}) {
  const t = useTranslations("backoffice.reports");
  const role = useRole();
  return (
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
        <Button
          variant="secondary"
          onClick={() => saveFile(new Blob([csv()], { type: "text/csv;charset=utf-8" }), fileName)}
        >
          {t("export")}
        </Button>
      ) : null}
    </div>
  );
}

export function ReportCard({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <Card as="section" flush aria-labelledby={id} className="flex min-w-0 flex-col">
      <h4 id={id} className="border-b border-line px-5 py-3.5 text-h4 max-sm:px-3">
        {title}
      </h4>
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
