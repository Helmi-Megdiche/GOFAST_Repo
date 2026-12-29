"use client";

import { useEffect, useRef } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Ltr, Textarea } from "@fastgo/ui";
import { REASON_MAX, type DriverCash, type QueueItem } from "@/lib/dispatch";
import { CashFigures } from "./cash-figures";
import type { Confirm } from "./use-dispatch";

/** The confirm step before an assignment (BO-06, BO-07, R304 D8). Both layouts of A06 use it. */
export function ConfirmPanel({
  confirm,
  leg,
  code,
  cash,
  reason,
  reasonRef,
  reasonMissing,
  locked,
  running,
  retry,
  onReason,
  onConfirm,
  onCancel,
  error,
}: {
  confirm: Confirm;
  leg: QueueItem["leg"];
  code: string;
  /** Set for an approval over the ceiling: its figures, and a reason that is required. */
  cash: DriverCash | undefined;
  reason: string;
  reasonRef: React.Ref<HTMLTextAreaElement>;
  reasonMissing: boolean;
  /** The request of a first try is kept for the retry: its reason cannot change. */
  locked: boolean;
  running: boolean;
  retry: boolean;
  onReason: (value: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  /** Why the request is still to be sent (busy, lost answer). */
  error: string | null;
}) {
  const t = useTranslations("backoffice.dispatch.confirm");
  const phone = confirm.via === "phone";
  const title = t(cash ? "titleApproval" : phone ? "titlePhone" : "titleOffer");
  const actions = useRef<HTMLDivElement>(null);
  // The buttons are disabled while the request runs, which drops the focus: it comes back to the card for a retry (and Escape works).
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) actions.current?.querySelector("button")?.focus();
    wasRunning.current = running;
  }, [running]);
  return (
    <Card
      as="section"
      aria-label={title}
      className="flex flex-col gap-3 border-orange"
      onKeyDown={(e: React.KeyboardEvent) => {
        // Escape cancels the step, except while a request runs: the answer must be read first.
        if (e.key === "Escape") {
          e.preventDefault();
          if (!running) onCancel();
        }
      }}
    >
      <h3 className="text-h4">{title}</h3>
      <p className="text-sm">
        {t.rich(`${phone ? "textPhone" : "textOffer"}${leg === "delivery" ? "Delivery" : ""}`, {
          // isolated (FSI, PDI): the dot of "Sami T." stays with the name in Arabic
          name: `\u2068${confirm.driver.name}\u2069`,
          code: () => <Ltr mono>{code}</Ltr>,
        })}
      </p>
      {confirm.driver.reasons.includes("onLeave") ? (
        <Alert tone="warning">{t("onLeave")}</Alert>
      ) : null}
      {cash ? (
        <>
          <CashFigures cash={cash} confirm />
          <Field
            label={t("approvalReason")}
            hint={t("approvalHint", { max: REASON_MAX })}
            error={reasonMissing ? t("approvalRequired") : undefined}
            required
          >
            <Textarea
              ref={reasonRef}
              value={reason}
              maxLength={REASON_MAX}
              disabled={locked || running}
              onChange={(e) => onReason(e.target.value)}
            />
          </Field>
          <p className="text-sm font-medium">{t("approvalScope")}</p>
        </>
      ) : phone ? (
        <Field label={t("reason")} hint={t("reasonHint", { max: REASON_MAX })}>
          <Textarea
            value={reason}
            maxLength={REASON_MAX}
            disabled={locked || running}
            onChange={(e) => onReason(e.target.value)}
          />
        </Field>
      ) : null}
      {error ? <Alert tone="error">{error}</Alert> : null}
      <div ref={actions} className="flex flex-wrap gap-2">
        <Button disabled={running} onClick={onConfirm}>
          {running ? t("sending") : retry ? t("retry") : t(cash ? "approve" : "confirm")}
        </Button>
        <Button variant="ghost" disabled={running} autoFocus onClick={onCancel}>
          {t("cancel")}
        </Button>
      </div>
    </Card>
  );
}
