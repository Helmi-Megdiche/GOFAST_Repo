import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { RECURRING_SMS_TOPIC } from "./recurring.repo.ts";
import { smsLocale, type WorkerWarn } from "./tracking-sms.ts";

const templates = {
  fr: fr.apiSms.recurring,
  ar: ar.apiSms.recurring,
  en: en.apiSms.recurring,
} as const;
const logger = new Logger("worker");

/** The date of the pickup and the link to the customer's recurring orders: no address, name or amount. */
export function recurringText(
  locale: string,
  kind: "price" | "failed",
  startAt: string,
  merchant: boolean,
  publicWebUrl: string,
): string {
  const l = smsLocale(locale);
  const page = `${publicWebUrl}/${l}/${merchant ? "pro" : "compte"}/commandes/recurrentes`;
  return templates[l][kind === "price" ? "priceChanged" : "notPlaced"]
    .replace("{date}", formatDate(startAt, l, "date"))
    .replace("{url}", page);
}

/** One pass over the SMS of the days with no order (CMD-11), as the other notices (`runOutboxPass`). SMS only, no WhatsApp. */
export async function runRecurringSms(
  db: Db,
  sender: SmsSender,
  publicWebUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{
    recurring_order_id?: string;
    day?: string;
    start_at?: string;
    kind?: "price" | "failed";
  }>(db, { topics: [RECURRING_SMS_TOPIC], job: "sms_recurring", now, warn }, async (row) => {
    const { recurring_order_id: id, day, start_at: startAt, kind } = row.payload;
    if (!id || !day || !startAt || !kind) return null;
    const found = await db.withWorker(
      async (own) =>
        (
          await own.execute(
            sql`select core.sms_recurring_payload(${id}::uuid, ${day}::date) as p`,
          )
        ).rows[0] as { p: { phone: string; locale: string; merchant: boolean } | null },
    );
    const { p } = found;
    if (!p) return null;
    const text = recurringText(p.locale, kind, startAt, p.merchant, publicWebUrl);
    return () => sender.send(p.phone, text);
  });
}
