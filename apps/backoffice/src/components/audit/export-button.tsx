"use client";

import { useRef, useState } from "react";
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
import { saveFile } from "../save-file";
import { useSession } from "../session";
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
  const { client, reload } = useSession();
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<"none" | "failed" | "truncated">("none");
  // A ref, not the state: two clicks in the same tick must not start two exports.
  const running = useRef(false);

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
      const change = changeOf(event.details);
      return change ? [side(change.before), side(change.after)] : ["", ""];
    },
    intact: (intact) => audit(intact ? "yes" : "no"),
  };

  async function run() {
    if (running.current || disabled) return;
    running.current = true;
    setBusy(true);
    setOutcome("none");
    try {
      const answer = await collectAudit(client, auditQuery(filters));
      if (answer.status === "unauthorized") return reload();
      if (answer.status !== "ok") return setOutcome("failed");
      saveFile(
        new Blob([auditCsv(answer.items, labels)], { type: "text/csv;charset=utf-8" }),
        auditFileName(filters.from, filters.to),
      );
      setOutcome(answer.truncated ? "truncated" : "none");
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant="secondary"
        aria-busy={busy}
        aria-disabled={busy || disabled}
        onClick={() => void run()}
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
