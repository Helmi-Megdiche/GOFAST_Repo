import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const CONTACT_RECEIPT_TOPIC = "email.contactReceipt";
const templates = {
  fr: fr.apiEmail.contactReceipt,
  ar: ar.apiEmail.contactReceipt,
  en: en.apiEmail.contactReceipt,
} as const;

type Found = {
  p: { email: string; reference: string; locale: string; created_at: string } | null;
};

/**
 * FE-06 (R904): the acknowledgement of a contact request, in the language of the page it was sent from. The reference and nothing else:
 * the address is not verified, so the message may reach a stranger, and nothing the person typed (name, message, phone, tracking code)
 * goes in it. No link.
 */
export function contactReceiptEmail(
  locale: string,
  reference: string,
): Pick<Email, "subject" | "text" | "lang"> {
  const lang = Object.hasOwn(templates, locale) ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    lang,
    subject: t.subject.replace("{reference}", reference),
    text: t.text.replace("{reference}", reference),
  };
}

const logger = new Logger("worker");

/**
 * One pass over the contact receipts of the outbox (`runOutboxPass`, with the tries of the order confirmations). The row holds the ticket
 * id only (a receipt older than `contactReceiptMaxAgeMs` is dropped); the address is read now, through `core.email_contact_receipt_payload`, in its own short transaction. Returns how many rows
 * were closed.
 */
export async function runContactReceipts(
  db: Db,
  sender: EmailSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ ticket_id?: string }>(
    db,
    {
      topics: [CONTACT_RECEIPT_TOPIC],
      job: "contact_receipt",
      now,
      warn,
      tryAfterSeconds: PROVISIONAL.orderEmailTryAfterSeconds,
    },
    async (row) => {
      const { p } = await db.withWorker(
        async (own) =>
          (
            await own.execute(
              sql`select core.email_contact_receipt_payload(${row.payload.ticket_id ?? null}::uuid) as p`,
            )
          ).rows[0] as Found,
      );
      // nobody to write to: the row is closed and emptied
      if (!p) return null;
      // held too long: dropped, the reference was shown on screen
      if (now().getTime() - new Date(p.created_at).getTime() > PROVISIONAL.contactReceiptMaxAgeMs)
        return null;
      return () =>
        sender.send({
          to: p.email,
          kind: "receipt",
          ref: row.id,
          ...contactReceiptEmail(p.locale, p.reference),
        });
    },
  );
}
