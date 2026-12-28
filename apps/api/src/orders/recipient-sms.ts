import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { SmsSender } from "../auth/sms.ts";
import type { Notice, NoticeRow } from "../notices/whatsapp.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  hashOf,
  mintRecipientToken,
  recipientLink,
  smsLocale,
  type WorkerWarn,
} from "./tracking-sms.ts";

/**
 * SUI-04: the recipient's SMS at the useful moments. The rows are written by the trigger of `core.status_events` (migration 0058), with the
 * order id only. "Order taken" is the tracking SMS of SUI-02; nothing goes to the sender.
 * Helmi, 28 Dec 2026: by SMS the recipient gets only the link and the failures. "Driver left" and "delivered" are WhatsApp's alone.
 */
export const RECIPIENT_SMS_TOPICS = ["sms.departure", "sms.failed", "sms.delivered"] as const;
type Topic = (typeof RECIPIENT_SMS_TOPICS)[number];
const templates = {
  fr: fr.apiSms,
  ar: ar.apiSms,
  en: en.apiSms,
} as const;
const KEYS: Record<Topic, "departure" | "deliveryFailed" | "delivered"> = {
  "sms.departure": "departure",
  "sms.failed": "deliveryFailed",
  "sms.delivered": "delivered",
};
/** The notices that never leave by SMS, not even when WhatsApp failed: their rows are closed and emptied. */
const WHATSAPP_ONLY: ReadonlySet<string> = new Set<Topic>(["sms.departure", "sms.delivered"]);
const logger = new Logger("worker");

const templateKey = (topic: Topic, final: boolean) =>
  final && topic === "sms.failed" ? "deliveryFailedFinal" : KEYS[topic];

/**
 * The text, in the order's language at send time (R904): the number is the same in the three; only the failure SMS has the link, no amount, no
 * code. `final` (R501: no failed parcel has a try left) swaps the invitation to pick a window for "goes back to the sender".
 */
export function recipientSmsText(
  topic: Topic,
  locale: string,
  trackingNumber: string,
  link?: string,
  final = false,
): string {
  return templates[smsLocale(locale)][templateKey(topic, final)]
    .replace("{tracking_number}", trackingNumber)
    .replace("{link}", link ?? "");
}

/**
 * The recipient notice of one outbox row, for SMS and WhatsApp alike (SUI-07): the phone, the number and the language are read
 * now through `core.sms_tracking_payload`; the failure notice mints a fresh link of the same lifetime as the tracking SMS's
 * (R503: the recipient picks a new window there). Its own transaction. Null = nothing to send (a closed account, R105).
 */
export async function prepareRecipientSms(
  db: Db,
  row: NoticeRow,
  webUrl: string,
  now: () => Date,
): Promise<Notice | null> {
  const topic = row.topic as Topic;
  // committed before the send: the order's lock ends here, with the minted link kept (GH-335)
  const { found, token, final } = await db.withWorker(async (own) => {
    const got = (
      await own.execute(
        sql`select core.sms_tracking_payload(${row.payload.order_id ?? null}::uuid) as p`,
      )
    ).rows[0] as { p: { phone: string; tracking_number: string; locale: string } | null };
    let token = "";
    let final = false;
    if (got.p && topic === "sms.failed") {
      // decided now, from the parcels' state: the link is the same either way, only the text differs
      final = !(
        (
          await own.execute(
            sql`select core.recipient_retry_left(${row.payload.order_id}::uuid) as left`,
          )
        ).rows[0] as { left: boolean }
      ).left;
      token = mintRecipientToken();
      const expires = new Date(now().getTime() + PROVISIONAL.recipientLinkDays * 86_400_000);
      await own.execute(
        sql`select core.mint_recipient_link(${row.payload.order_id}::uuid, ${hashOf(token)}, ${expires}::timestamptz)`,
      );
    }
    return { found: got.p, token, final };
  });
  if (!found) return null;
  const link = token ? recipientLink(found.locale, webUrl, token) : undefined;
  return {
    phone: found.phone,
    template: templateKey(topic, final),
    locale: smsLocale(found.locale),
    params: { tracking_number: found.tracking_number, ...(link ? { link } : {}) },
    text: recipientSmsText(topic, found.locale, found.tracking_number, link, final),
  };
}

/**
 * One pass over the recipient SMS of the outbox, as the tracking SMS: the pass of `runOutboxPass` (3 tries); the notice is
 * `prepareRecipientSms`'s; a `WHATSAPP_ONLY` row is closed without a send; the payload is emptied after the send or the last try. Returns how many rows were closed.
 */
export async function runRecipientSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
  afterWhatsapp = false,
): Promise<number> {
  // #733: preparing a notice mints a link, so nothing is prepared while no SMS would leave
  if (sender.room && !(await sender.room("notice"))) return 0;
  return runOutboxPass<{ order_id?: string }>(
    db,
    { topics: RECIPIENT_SMS_TOPICS, job: "sms_recipient", now, warn, afterWhatsapp },
    async (row) => {
      if (WHATSAPP_ONLY.has(row.topic)) return null;
      const notice = await prepareRecipientSms(db, row, webUrl, now);
      if (!notice) return null;
      return () => sender.send(notice.phone, notice.text, row.id, "notice");
    },
  );
}
