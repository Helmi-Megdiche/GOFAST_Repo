"use client";

import { type FormEvent } from "react";
import { Controller, useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useTranslations } from "next-intl";
import { Alert, Button, Card, Field, FileAttach, Input, Select, Textarea } from "@fastgo/ui";
import { isValidTrackingCode } from "@fastgo/domain";
import { contactTypeFromQuery } from "@/lib/contact-type";
import type { ContactField } from "@/lib/data/ports";
import { ParamFromUrl } from "@/components/param-from-url";
import { contactFormSchema, type ContactFormValues } from "@/lib/forms/schemas";
import { useErrorMessage } from "@/lib/forms/use-error-message";
import { Captcha } from "./captcha";
import { RequestSent } from "./request-sent";
import { useContactSubmission } from "./use-contact-submission";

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
 * The form of the server HTML is the one React hydrates, so the focus and the text typed
 * while the scripts load are kept. See <ParamFromUrl> for ?type=.
 */
export function ContactForm() {
  const t = useTranslations("contact");
  const message = useErrorMessage();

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
    defaultValues: {
      type: contactTypeFromQuery(""),
      name: "",
      phone: "",
      email: "",
      trackingCode: "",
      message: "",
      attachment: null,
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
      type: values.type,
      name: values.name,
      phone: values.phone,
      email: values.email,
      trackingCode: values.trackingCode,
      message: values.message,
      attachment: values.attachment,
      captcha: values.captchaToken,
    }),
  );

  if (ticket) {
    return (
      <RequestSent
        ticketId={ticket.id}
        receiptEmail={ticket.receiptEmail}
        kind={port.kind}
        className="md:basis-[460px]"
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
      className="flex flex-col gap-4 md:basis-[460px]"
    >
      <ParamFromUrl
        name="type"
        onValue={(type) => {
          if (type) resetField("type", { defaultValue: contactTypeFromQuery(type) });
        }}
      />
      <ParamFromUrl
        name="n"
        onValue={(number) => {
          // Only a well-formed tracking number fills the field.
          if (number && isValidTrackingCode(number))
            resetField("trackingCode", { defaultValue: number });
        }}
      />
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
        {isSubmitting ? t("form.sending") : t("form.submit")}
      </Button>
    </Card>
  );
}
