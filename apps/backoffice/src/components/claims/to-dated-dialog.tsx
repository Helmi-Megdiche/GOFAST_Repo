"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog } from "@fastgo/ui";
import { updateTicket, type Ticket } from "@/lib/claims";
import { FindingFields, useFindingError, useLateReason } from "./finding-fields";
import { useCategoryLabel, useClaimStep } from "./shared";

const EMPTY = { foundOn: "", foundTime: "" };

/**
 * R801: a claim moved to damage or loss states its finding first. `category` is the subject picked, null while closed; nothing is sent
 * until the change is submitted.
 */
export function useToDatedDialog(ticket: Ticket, onChanged: () => void) {
  const t = useTranslations("backoffice.claims.actions.toDated");
  const categoryLabel = useCategoryLabel();
  const findingError = useFindingError();
  const late = useLateReason();
  const step = useClaimStep<Ticket>();
  const [category, setCategory] = useState("");
  const [open, setOpen] = useState(false);
  /** The select that asked: it has the focus again once the window closes. */
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) opener.current?.focus();
  }, [open]);
  const [form, setForm] = useState(EMPTY);
  const [checked, setChecked] = useState(false);
  /** The last answer was "late": said in the words of this window. */
  const [wasLate, setWasLate] = useState(false);

  function reset() {
    late.drop();
    setWasLate(false);
    step.setError(null);
  }
  async function submit() {
    setChecked(true);
    if (findingError(form)) return;
    const lateReason = late.take();
    if (lateReason === null) return;
    const body = {
      category,
      found_on: form.foundOn,
      ...(form.foundTime ? { found_time: form.foundTime } : {}),
      ...(lateReason ? { late_reason: lateReason } : {}),
    };
    setWasLate(false);
    const done = await step.run(
      `${ticket.ref} ${JSON.stringify(body)}`,
      (client) => updateTicket(client, ticket.ref, body),
      (refusal) => {
        if (refusal === "reportedLate") {
          setWasLate(true);
          late.ask();
        } else onChanged();
      },
    );
    if (!done) return;
    setOpen(false);
    onChanged();
  }
  const dialog = (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      locked={step.busy}
      title={t("title", { category: categoryLabel(category) })}
      actions={
        <>
          <Button type="submit" variant="secondary" disabled={step.busy} autoFocus>
            {t("cancel")}
          </Button>
          <Button onClick={() => void submit()} disabled={step.busy} aria-busy={step.busy}>
            {t("submit")}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3 text-ink">
        <p>{t("text")}</p>
        <FindingFields
          {...form}
          error={checked ? findingError(form) : undefined}
          onChange={(patch) => {
            setForm((f) => ({ ...f, ...patch }));
            reset();
          }}
        />
        {wasLate ? (
          <Alert tone="warning">{t("late")}</Alert>
        ) : step.error ? (
          <Alert tone="error">{step.error}</Alert>
        ) : null}
        {late.field}
      </div>
    </Dialog>
  );
  return {
    dialog,
    ask: (picked: string, from: HTMLElement) => {
      opener.current = from;
      setCategory(picked);
      setForm(EMPTY);
      setChecked(false);
      reset();
      setOpen(true);
    },
  };
}
