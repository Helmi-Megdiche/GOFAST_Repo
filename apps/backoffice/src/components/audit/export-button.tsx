"use client";

import { useTranslations } from "next-intl";
import { Alert, Button, Ltr } from "@fastgo/ui";
import {
  EXPORT_MAX_ROWS,
  auditCsv,
  auditFileName,
  auditQuery,
  changeOf,
  collectAudit,
  type AuditCsvLabels,
  type AuditFilterState,
  type Entry,
} from "@/lib/audit";
import { useCsvExport } from "../use-csv-export";
import { useAuditText } from "./text";

const COLUMNS = [
  "date",
  "user",
  "role",
  "actionLabel",
  "actionCode",
  "entity",
  "entityId",
  "before",
  "after",
  "details",
  "intact",
  "requestId",
] as const;

/** Every page of the current filters as a CSV in the current language; a failed page gives no file. */
export function ExportButton({
  filters,
  disabled,
}: {
  filters: AuditFilterState;
  disabled: boolean;
}) {
  const t = useTranslations("backoffice.audit.export");
  const audit = useTranslations("backoffice.audit");
  const text = useAuditText();
  const { busy, outcome, run } = useCsvExport();

  const side = (entries: Entry[]) =>
    entries
      .map((e) =>
        e.key === null
          ? text.value(e.value)
          : `${text.field(e.key) ?? e.key}=${text.value(e.value)}`,
      )
      .join("; ");
  const labels: AuditCsvLabels = {
    headers: COLUMNS.map((c) => t(`columns.${c}`)),
    user: text.user,
    role: text.role,
    action: text.action,
    entity: text.entity,
    change: (event) => {
      const change = changeOf(event.details, event.names);
      return change ? [side(change.before), side(change.after)] : ["", ""];
    },
    intact: (intact) => audit(intact ? "yes" : "no"),
  };

  const download = () =>
    run(
      (client) => collectAudit(client, auditQuery(filters)),
      (entries) => ({
        text: auditCsv(entries, labels),
        name: auditFileName(filters.from, filters.to),
      }),
    );

  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        aria-busy={busy}
        aria-disabled={busy || disabled}
        onClick={() => {
          if (!disabled) void download();
        }}
      >
        {busy ? t("busy") : t("button")}
      </Button>
      {outcome === "failed" ? (
        <Alert tone="error">{t("error")}</Alert>
      ) : outcome === "truncated" ? (
        <Alert tone="warning">
          {t.rich("truncated", { max: String(EXPORT_MAX_ROWS), n: (c) => <Ltr>{c}</Ltr> })}
        </Alert>
      ) : null}
    </div>
  );
}
