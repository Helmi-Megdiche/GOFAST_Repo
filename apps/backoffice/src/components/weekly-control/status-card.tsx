"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Badge, Button, Card } from "@fastgo/ui";
import { dateOnlyToInstant } from "@/lib/dates";
import {
  addDays,
  checkWeeklyControl,
  type CheckRefusal,
  type WeeklyControl,
  type WeeklyControlCheck,
} from "@/lib/weekly-control";
import { ConfirmDialog } from "../confirm-dialog";
import { DateTime, ltrNumber, Name } from "../format";
import { useStepWith } from "../use-step";

/** Where the week stands: still running, to be checked (with the mark), or checked, by whom and when. */
export function StatusCard({
  control,
  justMarked,
  onMarked,
}: {
  control: WeeklyControl;
  justMarked: boolean;
  onMarked: () => void;
}) {
  const t = useTranslations("backoffice.weeklyControl");
  const locale = useLocale() as Locale;
  const { check, ended } = control;
  const state = check ? "checked" : ended ? "toCheck" : "running";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (justMarked) heading.current?.focus();
  }, [justMarked]);

  return (
    <Card
      as="section"
      aria-labelledby="week-status-title"
      data-state={state}
      className={`flex flex-wrap items-center justify-between gap-4 ${state === "checked" ? "border-success" : ""}`}
    >
      <div className="flex min-w-0 flex-1 basis-72 flex-col items-start gap-1.5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 ref={heading} tabIndex={-1} id="week-status-title" className="text-h4">
            {t("status.title")}
          </h2>
          <Badge
            tone={state === "checked" ? "success" : state === "toCheck" ? "warning" : "neutral"}
            icon={state === "checked" ? "check" : undefined}
          >
            {t(`status.${state}`)}
          </Badge>
        </div>
        <p className="text-sm">
          {check
            ? t.rich("status.checkedText", {
                name: check.by.name,
                bdi: (chunks) => <Name>{chunks}</Name>,
                time: () => <DateTime value={check.at} />,
              })
            : ended
              ? t("status.toCheckText")
              : t("status.runningText", {
                  date: formatDate(
                    dateOnlyToInstant(addDays(control.week_start, 7)),
                    locale,
                    "date",
                  ),
                })}
        </p>
        {!check && !control.required ? (
          <p className="text-sm text-muted">
            {t.rich("status.notRequired", { count: control.active_accountants, n: ltrNumber })}
          </p>
        ) : null}
        {/* Always in the page, so that its text is announced when it arrives. */}
        <p role="status" className="sr-only">
          {justMarked && check ? t("status.done") : null}
        </p>
      </div>
      {state === "toCheck" ? <MarkButton week={control.week_start} onMarked={onMarked} /> : null}
    </Card>
  );
}

function MarkButton({ week, onMarked }: { week: string; onMarked: () => void }) {
  const t = useTranslations("backoffice.weeklyControl");
  const [open, setOpen] = useState(false);
  const { busy, error, setError, run } = useStepWith<WeeklyControlCheck, CheckRefusal>((refusal) =>
    t(`refusals.${refusal}`),
  );
  const close = () => {
    setOpen(false);
    setError(null);
  };
  async function confirm() {
    // No Idempotency-Key: the route replays by state (the first mark answers again).
    const done = await run(week, (client) => checkWeeklyControl(client, week));
    if (!done) return;
    setOpen(false);
    onMarked();
  }
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t("status.mark")}</Button>
      <ConfirmDialog
        open={open}
        title={t("confirm.title")}
        confirm={t("confirm.confirm")}
        cancel={t("confirm.cancel")}
        sending={t("confirm.sending")}
        busy={busy}
        error={error}
        onConfirm={() => void confirm()}
        onClose={close}
      >
        <p>{t("confirm.text")}</p>
      </ConfirmDialog>
    </>
  );
}
