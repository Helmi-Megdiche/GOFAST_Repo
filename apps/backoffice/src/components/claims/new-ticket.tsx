"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CLAIM_CATEGORIES,
  CLAIM_LATE_REASON_MAX_CHARS,
  CLAIM_MESSAGE_MAX_CHARS,
  claimMessageProblem,
  findingProblem,
  hasReportDelay,
  normalizeTrackingCode,
  type Finding,
} from "@fastgo/domain";
import { Alert, Button, Dialog, Field, Input, Select, Textarea } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { createTicket } from "@/lib/claims";
import { todayTunis } from "@/lib/dates";
import { useClaimStep, useCategoryLabel } from "./shared";

const EMPTY = { order: "", category: "", foundOn: "", foundTime: "", message: "" };

/** The pickup is not known here: only the server can say the date is before it. */
const problemToday = (finding: Finding) =>
  findingProblem(finding, { atMs: Date.now(), earliestMs: 0 });

/** A claim opened for a customer on the phone (POST /v1/tickets). The message is theirs to read. */
export function NewTicket() {
  const t = useTranslations("backoffice.claims.new");
  const composer = useTranslations("backoffice.claims.composer");
  // The two fields of the finding are the website's own.
  const finding = useTranslations("claims.new");
  const errors = useTranslations("backoffice.claims.errors");
  const category = useCategoryLabel();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [checked, setChecked] = useState(false);
  /** R801: the server said it is late; staff may open it anyway with a reason. */
  const [askReason, setAskReason] = useState(false);
  const [reason, setReason] = useState("");
  const [reasonMissing, setReasonMissing] = useState(false);
  const reasonRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (askReason) reasonRef.current?.focus();
  }, [askReason]);
  const step = useClaimStep<{ ref: string }>();
  const { error, setError, run } = step;
  // Stays true until the page of the new ticket replaces this one: a second click would open a second ticket.
  const [made, setMade] = useState(false);
  const busy = step.busy || made;
  const problem = claimMessageProblem(form.message);
  const messageError =
    problem === "minLength"
      ? composer("required")
      : problem === "maxLength"
        ? composer("tooLong", { max: String(CLAIM_MESSAGE_MAX_CHARS) })
        : problem
          ? composer("invalidText")
          : undefined;
  const dated = hasReportDelay(form.category);
  const stated = dated ? { foundOn: form.foundOn, foundTime: form.foundTime || null } : null;
  const found = stated?.foundOn ? problemToday(stated) : null;
  const findingError = !stated
    ? undefined
    : !stated.foundOn
      ? errors("foundOnRequired")
      : found === "invalid"
        ? errors("foundOnInvalid")
        : found === "inFuture"
          ? errors("foundInFuture")
          : undefined;
  const set = (patch: Partial<typeof EMPTY>) => {
    setForm((f) => ({ ...f, ...patch }));
    // Another order, subject or date is another question: the reason given for the last one is dropped.
    if (askReason && !("message" in patch)) {
      setAskReason(false);
      setReason("");
      setReasonMissing(false);
      setError(null);
    }
  };
  async function submit() {
    setChecked(true);
    const order_code = normalizeTrackingCode(form.order);
    if (!order_code || !form.category || findingError || problem) return;
    const lateReason = askReason ? reason.trim() : "";
    setReasonMissing(askReason && !lateReason);
    if (askReason && !lateReason) {
      reasonRef.current?.focus();
      return;
    }
    const body = {
      order_code,
      category: form.category,
      message: form.message,
      ...(stated ? { found_on: stated.foundOn } : {}),
      ...(stated?.foundTime ? { found_time: stated.foundTime } : {}),
      ...(lateReason ? { late_reason: lateReason } : {}),
    };
    const created = await run(
      JSON.stringify(body),
      (client, key) => createTicket(client, body, key),
      (refusal) => {
        if (refusal === "reportedLate") setAskReason(true);
      },
    );
    if (!created) return;
    setMade(true);
    router.push(`/reclamations/${created.ref}`);
  }
  return (
    <>
      <Button
        data-new-ticket
        onClick={() => {
          setError(null);
          setOpen(true);
        }}
      >
        {t("button")}
      </Button>
      <Dialog
        open={open}
        onClose={() => setOpen(false)}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="secondary" disabled={busy} autoFocus>
              {t("cancel")}
            </Button>
            <Button onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {t("submit")}
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-3 text-ink">
          <Field
            label={t("order")}
            error={checked && !form.order.trim() ? t("orderRequired") : undefined}
          >
            <Input
              dir="ltr"
              autoComplete="off"
              value={form.order}
              onChange={(e) => set({ order: e.target.value })}
            />
          </Field>
          <Field label={t("category")} error={checked && !form.category ? t("choose") : undefined}>
            <Select value={form.category} onChange={(e) => set({ category: e.target.value })}>
              <option value="">{t("choose")}</option>
              {CLAIM_CATEGORIES.map((c) => (
                <option key={c} value={c}>
                  {category(c)}
                </option>
              ))}
            </Select>
          </Field>
          {dated ? (
            <div className="grid grid-cols-1 items-start gap-3 sm:grid-cols-2">
              <Field
                label={finding("foundOn")}
                hint={t("foundOnHint")}
                error={checked ? findingError : undefined}
                required
              >
                <Input
                  type="date"
                  dir="ltr"
                  max={todayTunis()}
                  value={form.foundOn}
                  onChange={(e) => set({ foundOn: e.target.value })}
                />
              </Field>
              <Field label={t("foundTime")}>
                <Input
                  type="time"
                  dir="ltr"
                  value={form.foundTime}
                  onChange={(e) => set({ foundTime: e.target.value })}
                />
              </Field>
            </div>
          ) : null}
          <Field label={t("message")} hint={t("hint")} error={checked ? messageError : undefined}>
            <Textarea
              dir="auto"
              value={form.message}
              onChange={(e) => set({ message: e.target.value })}
            />
          </Field>
          {error ? <Alert tone="error">{error}</Alert> : null}
          {askReason ? (
            <Field
              label={t("lateReason")}
              hint={t("lateReasonHint")}
              error={reasonMissing && !reason.trim() ? t("lateReasonRequired") : undefined}
              required
            >
              <Input
                ref={reasonRef}
                dir="auto"
                maxLength={CLAIM_LATE_REASON_MAX_CHARS}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
            </Field>
          ) : null}
        </div>
      </Dialog>
    </>
  );
}
