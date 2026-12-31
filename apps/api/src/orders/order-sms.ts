import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import type { SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { smsLocale, type WorkerWarn } from "./tracking-sms.ts";

/** CMD-06: the outbox topic of the sender's confirmation SMS. The row holds ids only. */
export const ORDER_SMS_TOPIC = "sms.orderCreated";
const templates = {
  fr: fr.apiSms.orderCreated,
  ar: ar.apiSms.orderCreated,
  en: en.apiSms.orderCreated,
} as const;
const logger = new Logger("worker");

/** The tracking number and the public tracking page only: no amount, address or name. */
export function orderSmsText(locale: string, trackingNumber: string, webUrl: string): string {
  const lang = smsLocale(locale);
  return templates[lang]
    .replace("{tracking_number}", trackingNumber)
    .replace("{link}", `${webUrl}/${lang}/suivi?n=${trackingNumber}`);
}

/**
 * One pass over the confirmation SMS of the outbox (`runOutboxPass`). The phone and the language of the account are read now, through
 * `core.sms_order_payload`: nothing for an erased account, a missing phone or a canceled order. SMS only, no WhatsApp.
 */
export async function runOrderSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ order_id?: string; account_id?: string }>(
    db,
    { topics: [ORDER_SMS_TOPIC], job: "sms_order", now, warn },
    async (row) => {
      const { p } = await db.withWorker(
        async (own) =>
          (
            await own.execute(
              sql`select core.sms_order_payload(${row.payload.order_id ?? null}::uuid, ${row.payload.account_id ?? null}::uuid) as p`,
            )
          ).rows[0] as { p: { phone: string; tracking_number: string; locale: string } | null },
      );
      if (!p) return null;
      const text = orderSmsText(p.locale, p.tracking_number, webUrl);
      return () => sender.send(p.phone, text, row.id, "notice");
    },
  );
}
