"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import {
  CLAIM_CATEGORIES,
  CLAIM_MESSAGE_MAX_CHARS,
  claimMessageProblem,
  hasReportDelay,
  normalizeTrackingCode,
} from "@fastgo/domain";
import { Alert, Button, Dialog, Field, Input, Select, Textarea } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { createTicket, type ClaimRefusal } from "@/lib/claims";
import { AttachButton, AttachHint, ComposerFileList, useComposerFiles } from "./composer-files";
import { FindingFields, useFindingError, useLateReason } from "./finding-fields";
import { StepFields } from "../step-fields";
import { useCreateStepWith } from "../use-step";
import { useCategoryLabel } from "./shared";

const EMPTY = { order: "", category: "", foundOn: "", foundTime: "", message: "" };

/** A claim opened for a customer on the phone (POST /v1/tickets). The message is theirs to read. */
export function NewTicket({
  onStale,
}: {
  /** Closed after a lost answer: the ticket may be in the list. */
  onStale: () => void;
}) {
  const t = useTranslations("backoffice.claims.new");
  const composer = useTranslations("backoffice.claims.composer");
  const category = useCategoryLabel();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [checked, setChecked] = useState(false);
  /** R801: the server said it is late; staff may open it anyway with a reason. */
  const late = useLateReason();
  const checkFinding = useFindingError();
  const files = useComposerFiles();
  /** A submit was held back by a refused file. */
  const [stopped, setStopped] = useState(false);
  const hintId = useId();
  const attachBox = useRef<HTMLDivElement>(null);
  const refusals = useTranslations("backoffice.claims.errors");
  const step = useCreateStepWith<{ ref: string }, ClaimRefusal>((refusal) => refusals(refusal));
  const send = useId();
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
  const findingError = dated ? checkFinding(form) : undefined;
  const set = (patch: Partial<typeof EMPTY>) => {
    setForm((f) => ({ ...f, ...patch }));
    // Another order, subject or date is another question: the reason given for the last one is dropped.
    if (late.asked && !("message" in patch)) {
      late.drop();
      setError(null);
    }
  };
  async function submit() {
    setChecked(true);
    const order_code = normalizeTrackingCode(form.order);
    // Never sent without a file that was picked.
    setStopped(files.failed);
    if (!order_code || !form.category || findingError || problem) return;
    if (files.failed || files.uploading) return;
    const lateReason = late.take();
    if (lateReason === null) return;
    const body = {
      order_code,
      category: form.category,
      message: form.message,
      ...(dated ? { found_on: form.foundOn } : {}),
      ...(dated && form.foundTime ? { found_time: form.foundTime } : {}),
      ...(lateReason ? { late_reason: lateReason } : {}),
      ...(files.ids.length ? { attachment_ids: files.ids } : {}),
    };
    const created = await run(
      JSON.stringify(body),
      (client, key) => createTicket(client, body, key),
      (refusal) => {
        if (refusal === "reportedLate") late.ask();
        if (refusal === "attachmentNotFound") files.expire();
      },
    );
    if (!created) return;
    setMade(true);
    router.push(`/reclamations/${created.ref}`);
  }
  const close = () => {
    setOpen(false);
    if (!step.unsure) return;
    // What was typed may be a ticket already: the next form is new.
    step.setUnsure(false);
    setError(null);
    setForm(EMPTY);
    setChecked(false);
    setStopped(false);
    late.drop();
    files.clear();
    onStale();
  };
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
        onClose={close}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="secondary" disabled={busy} autoFocus>
              {t("cancel")}
            </Button>
            <Button
              id={send}
              onClick={() => void submit()}
              disabled={busy || files.uploading}
              aria-busy={busy}
            >
              {t("submit")}
            </Button>
          </>
        }
      >
        <StepFields
          step={{ busy, unsure: step.unsure }}
          send={send}
          className="flex flex-col gap-3 text-ink"
        >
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
            <FindingFields
              foundOn={form.foundOn}
              foundTime={form.foundTime}
              error={checked ? findingError : undefined}
              onChange={set}
            />
          ) : null}
          <Field label={t("message")} hint={t("hint")} error={checked ? messageError : undefined}>
            <Textarea
              dir="auto"
              value={form.message}
              onChange={(e) => set({ message: e.target.value })}
            />
          </Field>
          <ComposerFileList
            state={files}
            toClient
            readOnly={false}
            disabled={busy}
            onControlGone={() => attachBox.current?.querySelector("button")?.focus()}
          />
          <AttachButton
            boxRef={attachBox}
            hintId={hintId}
            disabled={busy}
            onOpen={() => {}}
            onPick={(picked) => {
              setStopped(false);
              files.add(picked);
            }}
          />
          <AttachHint id={hintId} />
          {stopped && files.failed ? <Alert tone="error">{composer("filesFirst")}</Alert> : null}
          {error ? <Alert tone="error">{error}</Alert> : null}
          {late.field}
        </StepFields>
      </Dialog>
    </>
  );
}
