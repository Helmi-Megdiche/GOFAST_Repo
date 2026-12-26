"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import {
  ACCOUNTING_EXPORT_MAX_DAYS,
  EXPORT_KINDS,
  currentMonthPeriod,
  downloadAccounting,
  periodProblem,
  type ExportKind,
  type PeriodProblem,
} from "@/lib/accounting";
import { createFileClient } from "@/lib/claim-files";
import { saveFile } from "../save-file";
import { todayTunis } from "@/lib/dates";
import { useSession } from "../session";

/** FIN-09 (DR26): the accountant export, with its own period. */
export function ExportCard() {
  const t = useTranslations("backoffice.accounting.export");
  const { reload: reloadSession } = useSession();
  const [client] = useState(() => createFileClient());
  const [period, setPeriod] = useState(() => currentMonthPeriod(todayTunis()));
  const [problem, setProblem] = useState<PeriodProblem | null>(null);
  const [busy, setBusy] = useState<ExportKind | null>(null);
  const [failed, setFailed] = useState(false);
  // The download that counts. A ref, not the state: two clicks in the same tick must not start two. None once the period changes or the
  // page is left: a file, an error or a sign-in that comes afterwards belongs to a period that is no longer on screen.
  const running = useRef<object | null>(null);
  useEffect(
    () => () => {
      running.current = null;
    },
    [],
  );
  const toField = useRef<HTMLInputElement>(null);

  const refuse = (next: PeriodProblem) => {
    setProblem(next);
    toField.current?.focus();
  };
  const change = (end: "from" | "to", value: string) => {
    setPeriod((current) => ({ ...current, [end]: value }));
    setProblem(null);
    running.current = null;
    setBusy(null);
    setFailed(false);
  };
  const run = async (kind: ExportKind) => {
    if (running.current) return;
    setFailed(false);
    const bad = periodProblem(period.from, period.to);
    if (bad) return refuse(bad);
    setProblem(null);
    const mine = {};
    running.current = mine;
    setBusy(kind);
    try {
      const answer = await downloadAccounting(client, kind, period.from, period.to);
      if (running.current !== mine) return;
      if (answer.status === "ok") saveFile(answer.blob, answer.fileName);
      else if (answer.status === "period") refuse(answer.problem);
      else if (answer.status === "unauthorized") reloadSession();
      else setFailed(true);
    } finally {
      if (running.current === mine) {
        running.current = null;
        setBusy(null);
      }
    }
  };

  return (
    <Card
      as="section"
      aria-labelledby="export-title"
      className="flex max-w-2xl min-w-0 flex-col gap-4"
    >
      <h2 id="export-title" className="text-h4">
        {t("title")}
      </h2>
      <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2 xl:grid-cols-1">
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
