import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatKg } from "@fastgo/domain";
import { formatMillimes } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { SmsSender } from "../auth/sms.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";

/** R208: the outbox topic of the sender's SMS "the parcel weighs more than declared". The row holds ids and the two weights. */
export const WEIGHT_SMS_TOPIC = "sms.weight";
const templates = {
  fr: fr.apiSms.weightOver,
  ar: ar.apiSms.weightOver,
  en: en.apiSms.weightOver,
} as const;
/** R208 (RA9): a merchant's text while the new price waits for their answer. */
const priced = {
  fr: fr.apiSms.weightPrice,
  ar: ar.apiSms.weightPrice,
  en: en.apiSms.weightPrice,
} as const;
type Locale = keyof typeof templates;
const logger = new Logger("worker");

/** The text (R903 languages): the parcel and the two weights in kilograms, and the new price when one waits (`totalMillimes`). */
export function weightText(
  locale: string,
  parcelNumber: string,
  measuredG: number,
  declaredG: number,
  totalMillimes: number | null = null,
): string {
  const l: Locale = locale in templates ? (locale as Locale) : "fr";
  return (totalMillimes === null ? templates : priced)[l]
    .replace("{parcel_number}", parcelNumber)
    .replace("{measured}", formatKg(measuredG, l))
    .replace("{declared}", formatKg(declaredG, l))
    .replace("{total}", totalMillimes === null ? "" : formatMillimes(totalMillimes, l));
}

/**
 * One pass over the weight SMS of the outbox, as the slot SMS (`runOutboxPass`): the phone, the number and the language are read
 * now through `core.sms_weight_payload` (nothing for a closed account, R105); after a send or the last failed try the payload is emptied.
 */
export async function runWeightSms(
  db: Db,
  sender: SmsSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{
    order_id?: string;
    parcel_id?: string;
    measured_g?: number;
    declared_g?: number;
  }>(db, { topics: [WEIGHT_SMS_TOPIC], job: "sms_weight", now, warn }, async (row) => {
    const { p } = await db.withWorker(
      async (own) =>
        (
          await own.execute(
            sql`select core.sms_weight_payload(${row.payload.order_id ?? null}::uuid, ${row.payload.parcel_id ?? null}::uuid, ${row.payload.measured_g ?? null}::integer) as p`,
          )
        ).rows[0] as {
          p: { phone: string; parcel_number: string; locale: string; total: number | null } | null;
        },
    );
    const { measured_g: measured, declared_g: declared } = row.payload;
    if (!p || measured === undefined || declared === undefined) return null;
    return () =>
      sender.send(p.phone, weightText(p.locale, p.parcel_number, measured, declared, p.total));
  });
}
