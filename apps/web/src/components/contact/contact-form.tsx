"use client";

import { Suspense, useState, type FormEvent } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, FileAttach, Input, Ltr, Select, Textarea } from "@fastgo/ui";
import { Confirmation } from "@/components/confirmation";
import { createContactKey } from "@/lib/contact-key";
import { contactTypeFromQuery } from "@/lib/contact-type";
import { contactPort } from "@/lib/data";
import type { ContactField, ContactResult } from "@/lib/data/ports";
import { contactFormSchema, type ContactFormValues } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { CaptchaAltcha } from "./captcha-altcha";
import { CaptchaMock } from "./captcha-mock";
import { TypeFromUrl } from "./type-from-url";

/** The form state's field of a refusal; `type` is a select that cannot be wrong, so it has no place of its own. */
const FORM_FIELD: Record<ContactField, keyof ContactFormValues | null> = {
  type: null,
  name: "name",
  phone: "phone",
  email: "email",
  trackingCode: "trackingCode",
  message: "message",
  attachment: "attachment",
  captchaToken: "captchaToken",
};

/**
 * Contact form (FE-06): 5 MB attachment, captcha, then the "ticket opened" confirmation.
 * The form of the server HTML is the one React hydrates, so the focus stays where the visitor put it
 * while the scripts load. Only <TypeFromUrl> is under Suspense: a boundary around the form would replace it.
 */
export function ContactForm() {
  const t = useTranslations("contact");
  const serverErrors = useTranslations("forms.serverErrors");
  const errorText = useTranslations("contact.errors");
  const [port] = useState(() => contactPort());
  // One Idempotency-Key per attempt: kept for a retry (a cut, a refusal), dropped once the ticket is open.
  const [attempt] = useState(() => createContactKey());
  const message = useErrorMessage();
  const [ticketId, setTicketId] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  const {
    register,
    handleSubmit,
    control,
    setValue,
    trigger,
    reset,
    resetField,
    setError,
    formState: { errors, isSubmitting },
  } = useForm<ContactFormValues>({
    resolver: zodResolver(contactFormSchema),
    // No default for the native fields: react-hook-form then reads them from the page, so what the visitor
    // typed or chose before the scripts loaded is kept. A default ("") would erase it.
    defaultValues: {
      attachment: null,
      captchaToken: "",
    },
  });

  /** The text of an answer that is not a ticket. Null when the answer shows on the fields only. */
  const refusal = (result: Exclude<ContactResult, { status: "created" }>): string | null => {
    switch (result.status) {
      case "invalid": {
        let focus = true;
        for (const [field, code] of Object.entries(result.fields) as [ContactField, string][]) {
          const name = FORM_FIELD[field];
          if (!name) continue;
          setError(name, { message: code }, { shouldFocus: focus });
          focus = false;
        }
        return result.other ? errorText("invalid") : null;
      }
      case "captchaFailed":
        // The answer is spent: the form drops it and the widget asks for a new challenge.
        setValue("captchaToken", "");
        return serverErrors("captchaFailed");
      case "wait": {
        const seconds = result.retryAfterSeconds;
        return seconds === null
          ? errorText("waitSoon")
          : errorText("wait", { minutes: Math.max(1, Math.ceil(seconds / 60)) });
      }
      case "keyReused":
        attempt.forget();
        return errorText("keyReused");
      case "unavailable":
        return errorText("unavailable");
    }
  };

  const onSubmit = handleSubmit(async (values) => {
    setServerError(null);
    const result = await port.submit(
      {
        type: values.type,
        name: values.name,
        phone: values.phone,
        email: values.email,
        trackingCode: values.trackingCode,
        message: values.message,
        attachment: values.attachment,
        captcha: values.captchaToken,
      },
      attempt.current(),
    );
    if (result.status === "created") {
      attempt.forget();
      setTicketId(result.ticketId);
      return;
    }
    setServerError(refusal(result));
  });

  if (ticketId) {
    return (
      <Confirmation className="md:basis-[460px]">
        <Card className="flex flex-col items-start gap-4">
          <Alert tone="success" className="w-full">
            <b>{t("success.title")}</b>
            <br />
            {t("success.ticket")} <Ltr mono>{ticketId}</Ltr>
            <br />
            {port.kind === "api" ? t("success.textApi") : t("success.text")}
          </Alert>
          <Button
            variant="ghost"
            onClick={() => {
              reset();
              setTicketId(null);
            }}
          >
            {t("success.again")}
          </Button>
        </Card>
      </Confirmation>
    );
  }

  return (
    <Card
      as="form"
      method="post"
      noValidate
      onSubmit={(event: FormEvent<HTMLFormElement>) => {
        // aria-disabled keeps the focus on the button while sending: ignore a second submit.
        if (isSubmitting) event.preventDefault();
        else void onSubmit(event);
      }}
      className="flex flex-col gap-4 md:basis-[460px]"
    >
      <Suspense fallback={null}>
        <TypeFromUrl
          onType={(type) => resetField("type", { defaultValue: contactTypeFromQuery(type) })}
        />
      </Suspense>
      <Field label={t("form.type")}>
        <Select {...register("type")}>
          <option value="question">{t("form.types.question")}</option>
          <option value="quote">{t("form.types.quote")}</option>
          <option value="claim">{t("form.types.claim")}</option>
        </Select>
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={t("form.name")} error={message(errors.name?.message)} required>
          <Input autoComplete="name" {...register("name")} />
        </Field>
        <Field label={t("form.phone")} error={message(errors.phone?.message)} required>
          <Input
            type="tel"
            dir="ltr"
            autoComplete="tel"
            placeholder="+216 20 000 000"
            {...register("phone")}
          />
        </Field>
      </div>
      <Field label={t("form.email")} error={message(errors.email?.message)} required>
        <Input type="email" dir="ltr" autoComplete="email" {...register("email")} />
      </Field>
      <Field label={t("form.tracking")} error={message(errors.trackingCode?.message)}>
        <Input
          dir="ltr"
          autoCapitalize="characters"
          spellCheck={false}
          placeholder="FG-7K4M-2QXP"
          {...register("trackingCode")}
        />
      </Field>
      <Field label={t("form.message")} error={message(errors.message?.message)} required>
        <Textarea {...register("message")} />
      </Field>
      <Controller
        control={control}
        name="attachment"
        render={({ field, fieldState }) => (
          <FileAttach
            ref={field.ref}
            label={t("form.attach")}
            removeLabel={t("form.removeAttachment")}
            value={field.value}
            onChange={(file) => {
              field.onChange(file);
              void trigger("attachment");
            }}
            error={message(fieldState.error?.message)}
          />
        )}
      />
      <Controller
        control={control}
        name="captchaToken"
        render={({ field, fieldState }) => {
          const captchaProps = {
            token: field.value,
            onToken: (token: string) => {
              field.onChange(token);
              if (token) void trigger("captchaToken");
            },
            error: message(fieldState.error?.message),
          };
          return port.kind === "api" ? (
            <CaptchaAltcha {...captchaProps} />
          ) : (
            <CaptchaMock {...captchaProps} />
          );
        }}
      />
      {serverError ? <Alert tone="error">{serverError}</Alert> : null}
      <Button type="submit" fullWidth aria-disabled={isSubmitting || undefined}>
        {isSubmitting ? t("form.sending") : t("form.submit")}
      </Button>
    </Card>
  );
}
