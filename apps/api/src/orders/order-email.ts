import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { WorkerWarn } from "./tracking-sms.ts";

export const ORDER_EMAIL_TOPIC = "email.orderConfirmation";
const templates = {
  fr: fr.apiEmail.orderConfirmation,
  ar: ar.apiEmail.orderConfirmation,
  en: en.apiEmail.orderConfirmation,
} as const;

type Found = { p: { email: string; tracking_number: string; locale: string } | null };

/**
 * CMD-06 (CLX1): the confirmation of a RECORDED order (R209: nobody at GOFAST has confirmed it yet), in the account's language (R904).
 * The link is the confirmation page: it has the slip and serves a customer and a merchant (the merchant space has no order page yet).
 * No name, phone, address, amount or attachment: the e-mail address may be unverified (#213), so the message may reach a stranger.
 * PROVISIONAL (the cahier gives no text): no attachment, sent at creation.
 */
export function orderEmail(
  locale: string,
  trackingNumber: string,
  webUrl: string,
): Pick<Email, "subject" | "text" | "lang"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    lang,
    subject: t.subject.replace("{tracking_number}", trackingNumber),
    text: t.text
      .replace("{tracking_number}", trackingNumber)
      .replace("{link}", `${webUrl}/${lang}/commander/confirmation?n=${trackingNumber}&from=email`),
  };
}

const logger = new Logger("worker");

/**
 * One pass over the confirmation e-mails of the outbox, with the mechanics of `runOutboxPass`: a database limit stops the
 * pass, the tries of `PROVISIONAL.orderEmailTryAfterSeconds`, then the payload is emptied. A held e-mail counts no try. The row holds ids only; the address is read now, through
 * `core.email_order_payload` (nothing when the account is closed, has no e-mail or refused them). Returns how many rows were closed.
 */
export async function runOrderEmails(
  db: Db,
  sender: EmailSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ order_id?: string; account_id?: string }>(
    db,
    {
      topics: [ORDER_EMAIL_TOPIC],
      job: "email",
      now,
      warn,
      tryAfterSeconds: PROVISIONAL.orderEmailTryAfterSeconds,
    },
    async (row) => {
      const { p } = await db.withWorker(
        async (own) =>
          (
            await own.execute(
              sql`select core.email_order_payload(${row.payload.order_id ?? null}::uuid, ${row.payload.account_id ?? null}::uuid) as p`,
            )
          ).rows[0] as Found,
      );
      // nobody to write to: the row is closed and emptied
      if (!p) return null;
      return () =>
        sender.send({
          to: p.email,
          kind: "notice",
          ref: row.id,
          ...orderEmail(p.locale, p.tracking_number, webUrl),
        });
    },
  );
}
