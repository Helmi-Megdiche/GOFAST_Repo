"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input } from "@fastgo/ui";
import { useErrorMessage } from "@/lib/forms/use-error-message";

export type AddressValues = { label: string; text: string; landmark: string };

/** What a save tells the form: keep it open with errors, or close it. */
export type SaveOutcome =
  | { status: "ok" }
  | { status: "gone" }
  | { status: "auth" }
  | { status: "forbidden" }
  | { status: "invalid"; fields: string[] }
  | { status: "failed" };

/**
 * Add or edit one address: a name, the address and an optional landmark. The zone is checked when it
 * is used (R201). Also the form of a merchant's pickup points (P06): `namespace` holds the wording,
 * `limits` the lengths the contract sets.
 */
export function AddressForm({
  namespace,
  limits,
  initial,
  onSave,
  onCancel,
}: {
  namespace: "addressBook.form" | "pickupPoints.form";
  limits?: Record<keyof AddressValues, number>;
  initial: AddressValues | null;
  onSave: (values: AddressValues) => Promise<SaveOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations(namespace);
  const tErrors = useTranslations("apiErrors");
  const message = useErrorMessage();
  const headingId = useId();
  const labelRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLInputElement>(null);
  const [values, setValues] = useState<AddressValues>({
    label: initial?.label ?? "",
    text: initial?.text ?? "",
    landmark: initial?.landmark ?? "",
  });
  const [errors, setErrors] = useState<{ label?: string; text?: string }>({});
  const [failed, setFailed] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const next = {
      label: values.label.trim() === "" ? "required" : undefined,
      text: values.text.trim() === "" ? "required" : undefined,
    };
    setErrors(next);
    setFailed(false);
    setForbidden(false);
    // The first field in error takes the focus.
    if (next.label) return labelRef.current?.focus();
    if (next.text) return textRef.current?.focus();
    setBusy(true);
    const outcome = await onSave(values);
    // "ok" and "gone" close the form (it unmounts); the other answers keep it, filled (R202 spirit).
    if (outcome.status === "ok" || outcome.status === "gone") return;
    // "auth": the page is leaving for sign-in; the form stays as it is and shows nothing new.
    if (outcome.status === "auth") return;
    setBusy(false);
    if (outcome.status === "forbidden") {
      setForbidden(true);
      return;
    }
    if (outcome.status === "invalid") {
      // The server names the inputs: each error goes on its own field (server text is never shown).
      const server = {
        label: outcome.fields.includes("label") ? "required" : undefined,
        text: outcome.fields.includes("text") ? "required" : undefined,
      };
      setErrors(server);
      if (server.label) labelRef.current?.focus();
      else if (server.text) textRef.current?.focus();
      else setFailed(true);
    } else {
      setFailed(true);
    }
  }

  return (
    <form noValidate aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h3 id={headingId} className="text-h4">
          {initial ? t("editTitle") : t("addTitle")}
        </h3>
        <Field label={t("label")} hint={t("labelHint")} error={message(errors.label)} required>
          <Input
            maxLength={limits?.label}
            ref={labelRef}
            value={values.label}
            onChange={(event) => setValues({ ...values, label: event.target.value })}
            autoFocus
          />
        </Field>
        <Field label={t("text")} error={message(errors.text)} required>
          <Input
            maxLength={limits?.text}
            ref={textRef}
            value={values.text}
            autoComplete="street-address"
            onChange={(event) => setValues({ ...values, text: event.target.value })}
          />
        </Field>
        <Field label={t("landmark")}>
          <Input
            maxLength={limits?.landmark}
            value={values.landmark}
            onChange={(event) => setValues({ ...values, landmark: event.target.value })}
          />
        </Field>
        {failed ? <Alert tone="error">{t("network")}</Alert> : null}
        {forbidden ? <Alert tone="error">{tErrors("ACCESS_DENIED")}</Alert> : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("save")}
          </Button>
          <Button variant="ghost" onClick={onCancel}>
            {t("cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}
