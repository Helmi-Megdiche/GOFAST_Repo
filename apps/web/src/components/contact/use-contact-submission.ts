"use client";

import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { createContactKey } from "@/lib/contact-key";
import { contactPort } from "@/lib/data";
import type { ContactField, ContactResult, ContactSubmission } from "@/lib/data/ports";

/**
 * FE-06 and FE-11: one contact request at a time, shared by the contact form and the merchants' quote
 * request: the port, the Idempotency-Key of the attempt, what a refusal says and the ticket opened.
 */
export function useContactSubmission({
  onInvalid,
  onCaptchaFailed,
}: {
  /** The refused fields with their error codes, to show under the form's own fields. */
  onInvalid: (fields: [ContactField, string][]) => void;
  /** The captcha answer is spent: the form drops it and the widget asks for a new challenge. */
  onCaptchaFailed: () => void;
}) {
  const serverErrors = useTranslations("forms.serverErrors");
  const errorText = useTranslations("contact.errors");
  // R904: the receipt e-mail is written in the language of the page.
  const locale = useLocale() as ContactSubmission["locale"];
  const [port] = useState(() => contactPort());
  // One Idempotency-Key per attempt: kept for a retry (a cut, a refusal), dropped once the ticket is open.
  const [attempt] = useState(() => createContactKey());
  const [ticket, setTicket] = useState<{ id: string; receiptEmail: boolean } | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  /** The text of an answer that is not a ticket. Null when the answer shows on the fields only. */
  const refusal = (result: Exclude<ContactResult, { status: "created" }>): string | null => {
    switch (result.status) {
      case "invalid":
        onInvalid(Object.entries(result.fields) as [ContactField, string][]);
        return result.other ? errorText("invalid") : null;
      case "captchaFailed":
        onCaptchaFailed();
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

  async function send(input: Omit<ContactSubmission, "locale">) {
    setServerError(null);
    const result = await port.submit({ ...input, locale }, attempt.current());
    if (result.status === "created") {
      attempt.forget();
      setTicket({ id: result.ticketId, receiptEmail: result.receiptEmail });
      return;
    }
    setServerError(refusal(result));
  }

  return { port, ticket, serverError, send, startOver: () => setTicket(null) };
}
