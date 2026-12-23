"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Dialog, Field, Icon, Input } from "@fastgo/ui";
import { useRouter } from "@/i18n/navigation";
import { createDriver, newDriverOf, type CreateAnswer } from "@/lib/drivers";
import { useSession } from "../session";

type Refused = Exclude<CreateAnswer, { status: "ok" | "unauthorized" }>;

/**
 * DR19 G, BO-11: a new driver, name and phone (the first-launch code goes to that number). Success opens the driver's page, where the phone
 * is registered next. `onStale` reads the list again when the dialog closes after an answer that may have changed it.
 */
export function CreateDriver({ onStale }: { onStale: () => void }) {
  const t = useTranslations("backoffice.drivers.create");
  const router = useRouter();
  const { client, reload: reloadSession } = useSession();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [problem, setProblem] = useState({ name: false, phone: false });
  const [refused, setRefused] = useState<Refused | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  // The list may no longer be right (an account may exist that it does not show): it is read again when the dialog closes.
  const stale = useRef(false);

  const close = () => {
    if (stale.current) onStale();
    stale.current = false;
    setOpen(false);
    setName("");
    setPhone("");
    setProblem({ name: false, phone: false });
    setRefused(null);
  };

  const submit = async () => {
    if (sending.current) return;
    setRefused(null);
    const form = newDriverOf(name, phone);
    if ("problems" in form) {
      setProblem(form.problems);
      return;
    }
    setProblem({ name: false, phone: false });
    sending.current = true;
    setBusy(true);
    const answer = await createDriver(client, form.body);
    // A success keeps the dialog busy until the driver's page replaces this one: nothing can be sent twice.
    if (answer.status === "ok") {
      router.push(`/livreurs/${answer.driver.driver_id}`);
      return;
    }
    sending.current = false;
    setBusy(false);
    if (answer.status === "unauthorized") reloadSession();
    else {
      if (answer.status === "unsure" || answer.status === "phoneTaken") stale.current = true;
      setRefused(answer);
    }
  };

  const invalid = (field: "name" | "phone") =>
    refused?.status === "invalid" && refused.fields.includes(field);
  const nameError = problem.name
    ? t("nameMissing")
    : invalid("name")
      ? t("nameRefused")
      : undefined;
  const phoneError = problem.phone
    ? t("phoneInvalid")
    : invalid("phone")
      ? t("phoneRefused")
      : refused?.status === "phoneTaken"
        ? t("errors.phoneTaken")
        : undefined;
  const message =
    refused === null || refused.status === "phoneTaken"
      ? null
      : refused.status === "invalid"
        ? refused.fields.includes("form")
          ? t("errors.form")
          : null
        : refused.status === "tooMany"
          ? t("errors.tooMany", { minutes: Math.ceil(refused.seconds / 60) })
          : t(`errors.${refused.status}`);

  return (
    <>
      <Button onClick={() => setOpen(true)}>
        <Icon name="plus" size="sm" />
        {t("action")}
      </Button>
      <Dialog
        open={open}
        onClose={close}
        locked={busy}
        title={t("title")}
        actions={
          <>
            <Button type="submit" variant="ghost" disabled={busy}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void submit()} disabled={busy} aria-busy={busy}>
              {busy ? t("sending") : t("submit")}
            </Button>
          </>
        }
      >
        {open ? (
          <div className="flex flex-col gap-4 text-start">
            <Field label={t("name")} required error={nameError}>
              <Input
                dir="auto"
                autoComplete="off"
                maxLength={120}
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setRefused(null);
                }}
              />
            </Field>
            <Field label={t("phone")} hint={t("phoneHint")} required error={phoneError}>
              <Input
                type="tel"
                dir="ltr"
                autoComplete="off"
                value={phone}
                onChange={(e) => {
                  setPhone(e.target.value);
                  setRefused(null);
                }}
              />
            </Field>
            {message ? <Alert tone="error">{message}</Alert> : null}
          </div>
        ) : null}
      </Dialog>
    </>
  );
}
