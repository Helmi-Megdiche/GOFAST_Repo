"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, RadioCard } from "@fastgo/ui";
import type { ApiKeyMode } from "@/lib/data/api-keys";
import { WEBHOOK_URL_MAX, webhookAddressRefusal, type WebhookInput } from "@/lib/data/webhooks";

/** What the form itself can say, under the address or above the buttons. */
export type WebhookFieldError =
  "required" | "https" | "invalid" | "urlNotAllowed" | "alreadyExists";
export type WebhookFormError = "tooMany" | "unavailable" | "needsContract";

/** What is left to show in the form after a creation; the parent handles every other outcome. */
export type WebhookFormOutcome = WebhookFieldError | WebhookFormError | "handled";

const MODES: ApiKeyMode[] = ["test", "live"];

export function WebhookForm({
  liveAllowed,
  onSave,
  onCancel,
}: {
  /** R104: false until the contract is approved. */
  liveAllowed: boolean;
  onSave: (input: WebhookInput) => Promise<WebhookFormOutcome>;
  onCancel: () => void;
}) {
  const t = useTranslations("webhooks");
  const tKeys = useTranslations("apiKeys");
  const headingId = useId();
  const urlRef = useRef<HTMLInputElement>(null);
  // Set before the state is drawn: a double submit would send twice (no Idempotency-Key).
  const sending = useRef(false);
  const [url, setUrl] = useState("");
  const [mode, setMode] = useState<ApiKeyMode>("test");
  const [error, setError] = useState<WebhookFieldError | undefined>();
  const [formError, setFormError] = useState<WebhookFormError | undefined>();
  const [busy, setBusy] = useState(false);

  function refuseUrl(code: WebhookFieldError) {
    setError(code);
    urlRef.current?.focus();
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    setError(undefined);
    setFormError(undefined);
    const address = url.trim();
    if (address === "") return refuseUrl("required");
    if (!address.startsWith("https://")) return refuseUrl("https");
    // An IP, localhost or a port is refused here: nothing is sent, and the form keeps what was typed.
    const refused = webhookAddressRefusal(address);
    if (refused) return refuseUrl(refused);
    sending.current = true;
    setBusy(true);
    const outcome = await onSave({ url: address, mode });
    if (outcome === "handled") return;
    sending.current = false;
    setBusy(false);
    if (outcome === "tooMany" || outcome === "unavailable" || outcome === "needsContract")
      setFormError(outcome);
    else refuseUrl(outcome);
  }

  return (
    <form noValidate method="post" aria-labelledby={headingId} onSubmit={onSubmit}>
      <Card className="flex flex-col gap-4">
        <h3 id={headingId} className="text-h4">
          {t("form.title")}
        </h3>
        <Field
          label={t("form.url")}
          hint={t("form.urlHint")}
          error={error ? t(`form.errors.${error}`) : undefined}
          required
        >
          <Input
            ref={urlRef}
            type="url"
            dir="ltr"
            value={url}
            maxLength={WEBHOOK_URL_MAX}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            onChange={(event) => setUrl(event.target.value)}
          />
        </Field>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1.5 text-xs font-medium text-ink">{t("form.mode")}</legend>
          {MODES.map((value) => (
            <RadioCard
              key={value}
              name="webhook-mode"
              value={value}
              checked={mode === value}
              disabled={value === "live" && !liveAllowed}
              onChange={() => setMode(value)}
              title={tKeys(`modes.${value}`)}
              description={
                value === "live" && !liveAllowed ? tKeys("contract.live") : t(`modeHints.${value}`)
              }
            />
          ))}
        </fieldset>
        {formError ? (
          <Alert tone="error">
            {formError === "needsContract" ? tKeys("contract.text") : t(`form.errors.${formError}`)}
          </Alert>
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
