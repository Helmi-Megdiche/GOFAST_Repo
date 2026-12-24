import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatDate } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { SmsSender } from "../auth/sms.ts";
import type { Notice, NoticeRow } from "../notices/whatsapp.ts";
import { smsLocale, type WorkerWarn } from "./tracking-sms.ts";

/** T12: the outbox topic of the sender's SMS "the recipient picked a window". The row holds the order and the window only. */
export const SLOT_SMS_TOPIC = "sms.slot";
const templates = {
  fr: fr.apiSms.slotChosen,
  ar: ar.apiSms.slotChosen,
  en: en.apiSms.slotChosen,
} as const;
const logger = new Logger("worker");

/** The text: the tracking number and the window in Tunis time (R903 languages), nothing else about the recipient. */
export function slotText(
  locale: string,
  trackingNumber: string,
  startAt: string,
  endAt: string,
): string {
  const l = smsLocale(locale);
  const p = slotParams(l, trackingNumber, startAt, endAt);
  return templates[l]
    .replace("{tracking_number}", p.tracking_number)
    .replace("{date}", p.date)
    .replace("{from}", p.from)
    .replace("{to}", p.to);
}

function slotParams(
  locale: "fr" | "ar" | "en",
  trackingNumber: string,
  startAt: string,
  endAt: string,
) {
  return {
    tracking_number: trackingNumber,
    date: formatDate(startAt, locale, "date"),
    from: formatDate(startAt, locale, "time"),
    to: formatDate(endAt, locale, "time"),
  };
}

/**
 * The slot notice of one outbox row, for SMS and WhatsApp alike (SUI-07): the phone, the number and the language are read now
 * through `core.sms_slot_payload`, in a transaction of its own. Null = nothing to send (a closed account, R105).
 */
export async function prepareSlotSms(db: Db, row: NoticeRow): Promise<Notice | null> {
  const found = await db.withWorker(
    async (own) =>
      (
        await own.execute(
          sql`select core.sms_slot_payload(${row.payload.order_id ?? null}::uuid) as p`,
        )
      ).rows[0] as { p: { phone: string; tracking_number: string; locale: string } | null },
  );
  const { p } = found;
  const { start_at: start, end_at: end } = row.payload;
  if (!p || !start || !end) return null;
  const locale = smsLocale(p.locale);
  return {
    phone: p.phone,
    template: "slotChosen",
    locale,
    params: slotParams(locale, p.tracking_number, start, end),
    text: slotText(p.locale, p.tracking_number, start, end),
  };
}

/**
 * One pass over the sender's slot SMS of the outbox, as the tracking SMS (`runOutboxPass`): the notice is `prepareSlotSms`'s;
 * after a send or the last failed try the payload is emptied.
 */
export async function runSlotSms(
  db: Db,
  sender: SmsSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
  afterWhatsapp = false,
): Promise<number> {
  return runOutboxPass<{ order_id?: string; start_at?: string; end_at?: string }>(
    db,
    { topics: [SLOT_SMS_TOPIC], job: "sms_slot", now, warn, afterWhatsapp },
    async (row) => {
      const notice = await prepareSlotSms(db, row);
      if (!notice) return null;
      return () => sender.send(notice.phone, notice.text);
    },
  );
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
