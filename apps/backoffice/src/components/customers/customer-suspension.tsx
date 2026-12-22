"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Textarea } from "@fastgo/ui";
import {
  reopenCustomer,
  suspendCustomer,
  suspensionMoved,
  suspensionStepOf,
  type CustomerRecord,
  type CustomerRefusal,
  type SuspensionStep,
} from "@/lib/customers";
import type { BackofficeRole } from "@fastgo/domain";
import { useStepWith } from "../use-step";

/**
 * "Suspendre" and "Rouvrir" (BOR8, BO-10, DR13). Both ask for a reason. When it is already done (someone else, or a first answer that was lost), the dialog closes, `onMoved`
 * gets the sentence and the record is read again; any other failure keeps the dialog and the text.
 */
export function CustomerSuspension({
  record,
  role,
  onOpen,
  onDone,
  onMoved,
}: {
  record: CustomerRecord;
  role: BackofficeRole;
  onOpen: () => void;
  onDone: (step: SuspensionStep) => void;
  onMoved: (message: string) => void;
}) {
  const t = useTranslations("backoffice.client.suspension");
  const errors = useTranslations("backoffice.customers.errors");
  const step = useStepWith<CustomerRecord, CustomerRefusal>((refusal) => errors(refusal));
  // The step the dialog was opened for: it stays when the record moves under it.
  const [opened, setOpened] = useState<SuspensionStep | null>(null);
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);
  const offered = suspensionStepOf(record, role);
  const shown = opened ?? offered ?? "suspend";
  const close = () => {
    setOpened(null);
    setReason("");
    setMissing(false);
    step.setError(null);
  };
  async function submit() {
    if (!opened) return;
    const text = reason.trim();
    setMissing(text === "");
    if (text === "") return;
    const send = opened === "suspend" ? suspendCustomer : reopenCustomer;
    const done = await step.run(
      `${opened} ${text}`,
      (client) => send(client, record.id, text),
      (refusal) => {
        if (!suspensionMoved(refusal)) return;
        close();
        onMoved(errors(refusal));
      },
    );
    if (!done) return;
    close();
    onDone(opened);
  }
  return (
    <>
      {offered ? (
        <Button
          variant={offered === "suspend" ? "danger" : "secondary"}
          onClick={() => {
            setOpened(offered);
            onOpen();
          }}
        >
          {t(offered)}
        </Button>
      ) : null}
      <Dialog
        open={opened !== null}
        onClose={close}
        locked={step.busy}
        title={t(`${shown}Title`)}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={step.busy}>
              {t("cancel")}
            </Button>
            <Button
              variant={shown === "suspend" ? "danger" : "primary"}
              onClick={() => void submit()}
              disabled={step.busy}
              aria-busy={step.busy}
            >
              {step.busy ? t("sending") : t(shown)}
            </Button>
          </>
        }
      >
        {opened ? (
          <div className="flex flex-col gap-4 text-start">
            <p>{t(`${opened}Text`)}</p>
            <Field
              label={t("reason")}
              hint={t("reasonHint")}
              required
              error={missing ? t("reasonMissing") : undefined}
            >
              <Textarea
                dir="auto"
                value={reason}
                maxLength={500}
                disabled={step.busy}
                onChange={(e) => {
                  setReason(e.target.value);
                  setMissing(false);
                }}
              />
            </Field>
            {step.error ? <Alert tone="error">{step.error}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
