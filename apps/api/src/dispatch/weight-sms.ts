import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatKg } from "@fastgo/domain";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { SmsSender } from "../auth/sms.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";

/** R208: the outbox topic of the sender's SMS "the parcel weighs more than declared". The row holds ids and the two weights. */
export const WEIGHT_SMS_TOPIC = "sms.weight";
const MAX_ATTEMPTS = 3;
const templates = {
  fr: fr.apiSms.weightOver,
  ar: ar.apiSms.weightOver,
  en: en.apiSms.weightOver,
} as const;
type Locale = keyof typeof templates;
const logger = new Logger("worker");
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

/** The text (R903 languages): the parcel and the two weights in kilograms. */
export function weightText(
  locale: string,
  parcelNumber: string,
  measuredG: number,
  declaredG: number,
): string {
  const l: Locale = locale in templates ? (locale as Locale) : "fr";
  return templates[l]
    .replace("{parcel_number}", parcelNumber)
    .replace("{measured}", formatKg(measuredG, l))
    .replace("{declared}", formatKg(declaredG, l));
}

type Row = {
  id: string;
  attempts: number;
  payload: { order_id?: string; parcel_id?: string; measured_g?: number; declared_g?: number };
};

/**
 * One pass over the weight SMS of the outbox, as the slot SMS: each row in its own savepoint; the phone, the number and the language are read
 * now through `core.sms_weight_payload` (nothing for a closed account, R105); after a send or the last failed try the payload is emptied.
 */
export async function runWeightSms(
  db: Db,
  sender: SmsSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${WEIGHT_SMS_TOPIC} and processed_at is null
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      let found: { p: { phone: string; parcel_number: string; locale: string } | null } | undefined;
      try {
        found = await tx.transaction(
          async (sp) =>
            (
              await sp.execute(
                sql`select core.sms_weight_payload(${row.payload.order_id ?? null}::uuid, ${row.payload.parcel_id ?? null}::uuid, ${row.payload.measured_g ?? null}::integer) as p`,
              )
            ).rows[0] as typeof found,
        );
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "sms_weight", code }));
          break;
        }
        warn(JSON.stringify({ event: "worker_row_error", job: "sms_weight", row: row.id, code }));
      }
      let done = false;
      if (found !== undefined) {
        const { measured_g: measured, declared_g: declared } = row.payload;
        if (!found.p || measured === undefined || declared === undefined) done = true;
        else {
          try {
            await sender.send(
              found.p.phone,
              weightText(found.p.locale, found.p.parcel_number, measured, declared),
            );
            done = true;
          } catch {
            // the reason is not logged: it could hold a phone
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
