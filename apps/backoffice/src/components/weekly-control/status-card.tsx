"use client";

import { useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatDate, type Locale } from "@fastgo/i18n";
import { Badge, Button, Card } from "@fastgo/ui";
import { Link } from "@/i18n/navigation";
import { dateOnlyToInstant } from "@/lib/dates";
import { pathOf } from "@/lib/nav";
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
  stale,
  onMarked,
  onStale,
}: {
  control: WeeklyControl;
  justMarked: boolean;
  /** The page was read again after a refused mark. */
  stale: boolean;
  onMarked: () => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.weeklyControl");
  const locale = useLocale() as Locale;
  const { check, ended } = control;
  const state = check ? "checked" : ended ? "toCheck" : "running";
  // The API refuses the mark while a listed gap is not closed (`openGaps`).
  const openGaps = control.cash_gaps.filter((gap) => gap.status !== "closed").length;
  const blocked = state === "toCheck" && openGaps > 0;
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (justMarked || stale) heading.current?.focus();
  }, [justMarked, stale]);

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
            : blocked
              ? t.rich("status.openGaps", { count: openGaps, n: ltrNumber })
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
        {blocked ? (
          <Link href={pathOf("caisses")} className="text-sm font-medium text-orange-dark underline">
            {t("gaps.link")}
          </Link>
        ) : null}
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
      {state === "toCheck" && !blocked ? (
        <MarkButton week={control.week_start} onMarked={onMarked} onStale={onStale} />
      ) : null}
    </Card>
  );
}

function MarkButton({
  week,
  onMarked,
  onStale,
}: {
  week: string;
  onMarked: () => void;
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.weeklyControl");
  const [open, setOpen] = useState(false);
  const { busy, error, setError, run } = useStepWith<WeeklyControlCheck, CheckRefusal>((refusal) =>
    t(`refusals.${refusal}`),
  );
  // A gap was opened since the page was read: the page reads again once the dialog is closed.
  const outOfDate = useRef(false);
  const close = () => {
    setOpen(false);
    setError(null);
    if (outOfDate.current) onStale();
  };
  async function confirm() {
    // No Idempotency-Key: the route replays by state (the first mark answers again).
    const done = await run(
      week,
      (client) => checkWeeklyControl(client, week),
      (refusal) => {
        outOfDate.current = refusal === "openGaps";
      },
    );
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
