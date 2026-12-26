"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { CLAIM_LATE_REASON_MAX_CHARS, findingProblem } from "@fastgo/domain";
import { Field, Input } from "@fastgo/ui";
import { todayTunis } from "@/lib/dates";

// R801: what states the finding of a damage or a loss, at the opening of a ticket and when its subject changes.

type Stated = { foundOn: string; foundTime: string };

/** What is wrong with the date and hour as typed. The pickup is not known here: only the server can say the date is before it. */
export function useFindingError() {
  const errors = useTranslations("backoffice.claims.errors");
  return ({ foundOn, foundTime }: Stated): string | undefined => {
    if (!foundOn) return errors("foundOnRequired");
    const problem = findingProblem(
      { foundOn, foundTime: foundTime || null },
      { atMs: Date.now(), earliestMs: 0 },
    );
    if (problem === "invalid") return errors("foundOnInvalid");
    if (problem === "inFuture") return errors("foundInFuture");
    return undefined;
  };
}

export function FindingFields({
  foundOn,
  foundTime,
  error,
  onChange,
}: Stated & { error: string | undefined; onChange: (patch: Partial<Stated>) => void }) {
  const t = useTranslations("backoffice.claims.new");
  // The label of the date is the website's own.
  const finding = useTranslations("claims.new");
  return (
    <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
      <Field label={finding("foundOn")} hint={t("foundOnHint")} error={error} required>
        <Input
          type="date"
          dir="ltr"
          max={todayTunis()}
          value={foundOn}
          onChange={(e) => onChange({ foundOn: e.target.value })}
        />
      </Field>
      <Field label={t("foundTime")}>
        <Input
          type="time"
          dir="ltr"
          value={foundTime}
          onChange={(e) => onChange({ foundTime: e.target.value })}
        />
      </Field>
    </div>
  );
}

/** The reason that takes a claim after the delay. Asked once the server says it is late; `drop` when the question changes. */
export function useLateReason() {
  const t = useTranslations("backoffice.claims.new");
  const [asked, setAsked] = useState(false);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (asked) ref.current?.focus();
  }, [asked]);
  return {
    asked,
    ask: () => setAsked(true),
    drop: () => {
      setAsked(false);
      setReason("");
      setMissing(false);
    },
    /** The reason to send ("" when none is asked), or null when it is asked and missing. */
    take: (): string | null => {
      const value = asked ? reason.trim() : "";
      setMissing(asked && !value);
      if (!asked || value) return value;
      ref.current?.focus();
      return null;
    },
    field: asked ? (
      <Field
        label={t("lateReason")}
        hint={t("lateReasonHint")}
        error={missing && !reason.trim() ? t("lateReasonRequired") : undefined}
        required
      >
        <Input
          ref={ref}
          dir="auto"
          maxLength={CLAIM_LATE_REASON_MAX_CHARS}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </Field>
    ) : null,
  };
}
