import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "./tracking-sms.ts";

export const ORDER_EMAIL_TOPIC = "email.orderConfirmation";
const MAX_ATTEMPTS = 3;
const templates = {
  fr: fr.apiEmail.orderConfirmation,
  ar: ar.apiEmail.orderConfirmation,
  en: en.apiEmail.orderConfirmation,
} as const;

type Row = { id: string; attempts: number; payload: { order_id?: string; account_id?: string } };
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
): Omit<Email, "to"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    subject: t.subject.replace("{tracking_number}", trackingNumber),
    text: t.text
      .replace("{tracking_number}", trackingNumber)
      .replace("{link}", `${webUrl}/${lang}/commander/confirmation?n=${trackingNumber}&from=email`),
  };
}

const logger = new Logger("worker");
/** A database limit (#139): the pass stops and the next one retries. 57014 is a statement that ran too long. */
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

/**
 * One pass over the confirmation e-mails of the outbox, with the mechanics of runTrackingSms (#188): a savepoint per row, a database limit
 * stops the pass, 3 tries, then the payload is emptied. The row holds ids only; the address is read now, through
 * `core.email_order_payload` (nothing when the account is closed, has no e-mail or refused them). Returns how many rows were closed.
 */
export async function runOrderEmails(
  db: Db,
  sender: EmailSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${ORDER_EMAIL_TOPIC} and processed_at is null
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      let found: Found | undefined;
      try {
        found = await tx.transaction(
          async (sp) =>
            (
              await sp.execute(
                sql`select core.email_order_payload(${row.payload.order_id ?? null}::uuid, ${row.payload.account_id ?? null}::uuid) as p`,
              )
            ).rows[0] as Found,
        );
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "email", code }));
          break;
        }
        // the message is not logged: it could hold an address
        warn(JSON.stringify({ event: "worker_row_error", job: "email", row: row.id, code }));
      }
      let done = false;
      if (found !== undefined) {
        if (!found.p)
          done = true; // nobody to write to: the row is closed and emptied
        else {
          try {
            const { email, locale, tracking_number: number } = found.p;
            await sender.send({ to: email, ...orderEmail(locale, number, webUrl) });
            done = true;
          } catch {
            // the reason is not logged: it could hold an address
          }
        }
      }
      const attempts = row.attempts + 1;
      if (done || attempts >= MAX_ATTEMPTS) {
        await tx.execute(
          sql`update core.outbox set attempts = ${attempts}, processed_at = ${now()}, payload = '{}'::jsonb where id = ${row.id}`,
        );
        closed += 1;
      } else {
        await tx.execute(sql`update core.outbox set attempts = ${attempts} where id = ${row.id}`);
      }
    }
    return closed;
  });
}
