"use client";

import { useMemo, type FormEvent } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, Input, Select, Textarea } from "@fastgo/ui";
import { Captcha } from "@/components/contact/captcha";
import { RequestSent } from "@/components/contact/request-sent";
import { useContactSubmission } from "@/components/contact/use-contact-submission";
import type { ContactField } from "@/lib/data/ports";
import {
  PARCEL_VOLUMES,
  quoteMessage,
  quoteRequestSchema,
  textLimit,
  type ParcelVolume,
  type QuoteRequestValues,
} from "@/lib/forms/quote-request";
import { useErrorMessage } from "@/lib/forms/use-error-message";

/** Where a refusal of the API shows; a field the visitor does not fill has no place. */
const FORM_FIELD: Partial<Record<ContactField, keyof QuoteRequestValues>> = {
  name: "shop",
  phone: "phone",
  email: "email",
  message: "message",
  captchaToken: "captchaToken",
};

/** FE-11 (W03, #devis): a merchant asks for a proposal; sent as a contact request of type "quote". */
export function QuoteRequestForm() {
  const t = useTranslations("merchants");
  const contact = useTranslations("contact");
  const message = useErrorMessage();
  const headerOf = (volume: ParcelVolume) => [
    t("form.intro"),
    t("form.volumeLine", { volume: t(`form.volumes.${volume}`) }),
  ];
  const maxText = textLimit(PARCEL_VOLUMES.map(headerOf));
  const schema = useMemo(() => quoteRequestSchema(maxText), [maxText]);

  const {
    register,
    handleSubmit,
    control,
    setValue,
    setError,
    trigger,
    reset,
    formState: { errors, isSubmitting },
  } = useForm<QuoteRequestValues>({
    resolver: zodResolver(schema),
    defaultValues: {
      shop: "",
      phone: "",
      email: "",
      volume: "",
      message: "",
      captchaToken: "",
    },
  });

  const { port, ticket, serverError, send, startOver } = useContactSubmission({
    onInvalid: (fields) => {
      let focus = true;
      for (const [field, code] of fields) {
        const name = FORM_FIELD[field];
        if (!name) continue;
        setError(name, { message: code }, { shouldFocus: focus });
        focus = false;
      }
    },
    onCaptchaFailed: () => setValue("captchaToken", ""),
  });

  const onSubmit = handleSubmit((values) =>
    send({
      type: "quote",
      name: values.shop,
      phone: values.phone,
      email: values.email,
      trackingCode: "",
      message: quoteMessage(headerOf(values.volume as ParcelVolume), values.message),
      attachment: null,
      captcha: values.captchaToken,
    }),
  );

  if (ticket) {
    return (
      <RequestSent
        ticketId={ticket.id}
        receiptEmail={ticket.receiptEmail}
        kind={port.kind}
        onAgain={() => {
          reset();
          startOver();
        }}
      />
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
      className="flex flex-col gap-4"
    >
      <Field label={t("form.shop")} error={message(errors.shop?.message)} required>
        <Input autoComplete="organization" {...register("shop")} />
      </Field>
      <Field label={contact("form.phone")} error={message(errors.phone?.message)} required>
        <Input
          type="tel"
          dir="ltr"
          autoComplete="tel"
          placeholder="+216 20 000 000"
          {...register("phone")}
        />
      </Field>
      <Field label={contact("form.email")} error={message(errors.email?.message)} required>
        <Input type="email" dir="ltr" autoComplete="email" {...register("email")} />
      </Field>
      <Field label={t("form.volume")} error={message(errors.volume?.message)} required>
        <Select {...register("volume")}>
          <option value="">{t("form.volumePlaceholder")}</option>
          {PARCEL_VOLUMES.map((volume) => (
            <option key={volume} value={volume}>
              {t(`form.volumes.${volume}`)}
            </option>
          ))}
        </Select>
      </Field>
      <Field
        label={t("form.message")}
        error={
          errors.message?.message === "messageTooLong"
            ? t("form.tooLong", { max: maxText })
            : message(errors.message?.message)
        }
      >
        <Textarea {...register("message")} />
      </Field>
      <Controller
        control={control}
        name="captchaToken"
        render={({ field, fieldState }) => (
          <Captcha
            kind={port.kind}
            token={field.value}
            onToken={(token) => {
              field.onChange(token);
              if (token) void trigger("captchaToken");
            }}
            error={message(fieldState.error?.message)}
          />
        )}
      />
      {serverError ? <Alert tone="error">{serverError}</Alert> : null}
      <Button type="submit" fullWidth aria-disabled={isSubmitting || undefined}>
        {isSubmitting ? contact("form.sending") : t("talk.cta")}
      </Button>
    </Card>
  );
}
