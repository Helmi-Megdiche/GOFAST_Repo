import type { requireEmail } from "../config.ts";
import { BrevoEmailSender } from "./brevo.ts";
import { ResendEmailSender } from "./resend.ts";
import type { EmailSender } from "./sender.ts";

/** The sender of the chosen provider, for the worker and the test command. */
export function providerSender(
  email: NonNullable<ReturnType<typeof requireEmail>>,
  transport?: typeof fetch,
): EmailSender {
  const Sender = email.provider === "resend" ? ResendEmailSender : BrevoEmailSender;
  return new Sender(email, transport);
}
