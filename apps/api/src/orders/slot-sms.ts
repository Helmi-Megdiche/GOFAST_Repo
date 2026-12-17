import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { SmsSender } from "../auth/sms.ts";
import type { WorkerWarn } from "./tracking-sms.ts";

/** T12: the outbox topic of the sender's SMS "the recipient picked a window". The row holds the order and the window only. */
export const SLOT_SMS_TOPIC = "sms.slot";
const MAX_ATTEMPTS = 3;
const templates = {
  fr: fr.apiSms.slotChosen,
  ar: ar.apiSms.slotChosen,
  en: en.apiSms.slotChosen,
} as const;
type Locale = keyof typeof templates;
const logger = new Logger("worker");
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

/** The text: the tracking number and the window in Tunis time (R903 languages), nothing else about the recipient. */
export function slotText(
  locale: string,
  trackingNumber: string,
  startAt: string,
  endAt: string,
): string {
  const l: Locale = locale in templates ? (locale as Locale) : "fr";
  return templates[l]
    .replace("{tracking_number}", trackingNumber)
    .replace("{date}", formatDate(startAt, l, "date"))
    .replace("{from}", formatDate(startAt, l, "time"))
    .replace("{to}", formatDate(endAt, l, "time"));
}

type Row = {
  id: string;
  attempts: number;
  payload: { order_id?: string; start_at?: string; end_at?: string };
};

/**
 * One pass over the sender's slot SMS of the outbox, as the tracking SMS: each row in its own savepoint; the phone, the number and the language
 * are read now through `core.sms_slot_payload` (nothing for a closed account, R105); after a send or the last failed try the payload is emptied.
 */
export async function runSlotSms(
  db: Db,
  sender: SmsSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${SLOT_SMS_TOPIC} and processed_at is null
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      let found:
        { p: { phone: string; tracking_number: string; locale: string } | null } | undefined;
      try {
        found = await tx.transaction(
          async (sp) =>
            (
              await sp.execute(
                sql`select core.sms_slot_payload(${row.payload.order_id ?? null}::uuid) as p`,
              )
            ).rows[0] as typeof found,
        );
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "sms_slot", code }));
          break;
        }
        warn(JSON.stringify({ event: "worker_row_error", job: "sms_slot", row: row.id, code }));
      }
      let done = false;
      if (found !== undefined) {
        if (!found.p || !row.payload.start_at || !row.payload.end_at) done = true;
        else {
          try {
            await sender.send(
              found.p.phone,
              slotText(
                found.p.locale,
                found.p.tracking_number,
                row.payload.start_at,
                row.payload.end_at,
              ),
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

/** R406: the recipient's shared position is erased once no link of the order works. Returns how many were erased. */
export const POSITION_ERASE_EVERY_MS = 5 * 60_000;
export async function runPurgeRecipientPositions(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`select core.purge_recipient_positions(${now()}::timestamptz) as n`,
    );
    return Number((r.rows[0] as { n: number }).n);
  });
}
