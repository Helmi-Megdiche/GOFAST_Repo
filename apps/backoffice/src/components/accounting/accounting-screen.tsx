"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { isBackofficeRole, rightOf } from "@fastgo/domain";
import { Alert, Button, Card, Field, Input, PageHeader } from "@fastgo/ui";
import {
  ACCOUNTING_EXPORT_MAX_DAYS,
  EXPORT_KINDS,
  currentMonthPeriod,
  downloadAccounting,
  periodProblem,
  type ExportKind,
  type PeriodProblem,
} from "@/lib/accounting";
import { todayTunis } from "@/lib/dates";
import { useSession } from "../session";

/**
 * A24 (FIN-09, DR02): the accounting screen. In L1 it holds the accountant export only, for the role that has DR26 (payments and refunds are
 * in it); the other roles of DR02 see that the journal comes later, and the export route is never called for them. No figure is shown here.
 */
export function AccountingScreen() {
  const t = useTranslations("backoffice.accounting");
  const { state } = useSession();
  const role = state.phase === "ready" && state.me ? state.me.role : null;
  return (
    <>
      <PageHeader title={t("title")} />
      {isBackofficeRole(role) && rightOf(role, "DR26") !== "–" ? <ExportCard /> : null}
      <p className="text-sm text-muted">{t("journalLater")}</p>
    </>
  );
}

function ExportCard() {
  const t = useTranslations("backoffice.accounting.export");
  const { client, reload: reloadSession } = useSession();
  const [period, setPeriod] = useState(() => currentMonthPeriod(todayTunis()));
  const [problem, setProblem] = useState<PeriodProblem | null>(null);
  const [busy, setBusy] = useState<ExportKind | null>(null);
  const [failed, setFailed] = useState(false);
  // A ref, not the state: two clicks in the same tick must not start two downloads.
  const running = useRef(false);
  const toField = useRef<HTMLInputElement>(null);

  const refuse = (next: PeriodProblem) => {
    setProblem(next);
    toField.current?.focus();
  };
  const change = (end: "from" | "to", value: string) => {
    setPeriod((current) => ({ ...current, [end]: value }));
    setProblem(null);
  };
  const run = async (kind: ExportKind) => {
    if (running.current) return;
    setFailed(false);
    const bad = periodProblem(period.from, period.to);
    if (bad) return refuse(bad);
    setProblem(null);
    running.current = true;
    setBusy(kind);
    try {
      const answer = await downloadAccounting(client, kind, period.from, period.to);
      if (answer.status === "ok") save(answer.blob, answer.fileName);
      else if (answer.status === "period") refuse(answer.problem);
      else if (answer.status === "unauthorized") reloadSession();
      else setFailed(true);
    } finally {
      running.current = false;
      setBusy(null);
    }
  };

  return (
    <Card as="section" aria-labelledby="export-title" className="flex max-w-2xl flex-col gap-4">
      <h2 id="export-title" className="text-h4">
        {t("title")}
      </h2>
      <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
        <Field label={t("from")}>
          <Input
            type="date"
            dir="ltr"
            value={period.from}
            onChange={(e) => change("from", e.target.value)}
          />
        </Field>
        <Field
          label={t("to")}
          error={problem ? t(`errors.${problem}`, { max: ACCOUNTING_EXPORT_MAX_DAYS }) : undefined}
        >
          <Input
            ref={toField}
            type="date"
            dir="ltr"
            value={period.to}
            onChange={(e) => change("to", e.target.value)}
          />
        </Field>
      </div>
      <div role="group" aria-label={t("kindsLabel")} className="flex flex-wrap gap-2">
        {EXPORT_KINDS.map((kind) => (
          <Button
            key={kind}
            size="sm"
            variant="secondary"
            aria-busy={busy === kind}
            aria-disabled={busy !== null}
            onClick={() => void run(kind)}
          >
            {t(`kinds.${kind}`)}
          </Button>
        ))}
      </div>
      {failed ? <Alert tone="error">{t("error")}</Alert> : null}
    </Card>
  );
}

/** Blob + object URL + a temporary link with `download`. */
function save(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoked a moment later: Firefox and older Safari can cancel a download whose URL is revoked at once.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
