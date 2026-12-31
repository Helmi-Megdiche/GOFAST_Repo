"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, RadioCard } from "@fastgo/ui";
import { API_KEY_NAME_MAX, type ApiKeyInput, type ApiKeyMode } from "@/lib/data/api-keys";
import type { FormErrorCode } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";

/** What is left to show in the form after a creation; the parent handles every other outcome. */
export type ApiKeyFormOutcome = "nameRefused" | "tooMany" | "needsContract" | "handled";

const MODES: ApiKeyMode[] = ["test", "live"];

export function ApiKeyForm({
  liveAllowed,
  onSave,
  onCancel,
}: {
  /** R104: false until the contract is approved. */
  liveAllowed: boolean;
  onSave: (input: ApiKeyInput) => Promise<ApiKeyFormOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations("apiKeys");
  const message = useErrorMessage();
  const headingId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  // Set before the state is drawn: a double submit would make two keys (no Idempotency-Key).
  const sending = useRef(false);
  const [name, setName] = useState("");
  const [mode, setMode] = useState<ApiKeyMode>("test");
  const [error, setError] = useState<FormErrorCode | undefined>();
  const [refusal, setRefusal] = useState<"tooMany" | "needsContract" | null>(null);
  const [busy, setBusy] = useState(false);

  function refuseName() {
    setError("required");
    nameRef.current?.focus();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    setRefusal(null);
    setError(undefined);
    if (name.trim() === "") return refuseName();
    sending.current = true;
    setBusy(true);
    const outcome = await onSave({ name: name.trim(), mode });
    if (outcome === "handled") return;
    sending.current = false;
    setBusy(false);
    if (outcome === "nameRefused") refuseName();
    else setRefusal(outcome);
  }

  return (
    <form noValidate method="post" aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h2 id={headingId} className="text-h4">
          {t("form.title")}
        </h2>
        <Field label={t("form.name")} hint={t("form.nameHint")} error={message(error)} required>
          <Input
            ref={nameRef}
            value={name}
            maxLength={API_KEY_NAME_MAX}
            autoComplete="off"
            autoFocus
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-xs font-medium text-ink">{t("form.mode")}</legend>
          {MODES.map((value) => (
            <RadioCard
              key={value}
              name="mode"
              value={value}
              checked={mode === value}
              disabled={value === "live" && !liveAllowed}
              onChange={() => setMode(value)}
              title={t(`modes.${value}`)}
              description={t(
                value === "live" && !liveAllowed ? "contract.live" : `modeHints.${value}`,
              )}
            />
          ))}
        </fieldset>
        {refusal ? (
          <Alert tone="error">{t(refusal === "tooMany" ? "tooMany" : "contract.text")}</Alert>
        ) : null}
        <div className="flex flex-wrap gap-3">
          <Button type="submit" disabled={busy}>
            {t("form.submit")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            {t("form.cancel")}
          </Button>
        </div>
      </Card>
    </form>
  );
}
