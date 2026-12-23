import { DELIVERY_ATTEMPTS_MAX } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { SmsSender } from "../auth/sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { hashOf, mintRecipientToken, type WorkerWarn } from "./tracking-sms.ts";

/**
 * SUI-04: the recipient's SMS at the useful moments. The rows are written by the trigger of `core.status_events` (migration 0058), with the
 * order id only. "Order taken" is the tracking SMS of SUI-02; nothing goes to the sender.
 */
export const RECIPIENT_SMS_TOPICS = ["sms.departure", "sms.failed", "sms.delivered"] as const;
type Topic = (typeof RECIPIENT_SMS_TOPICS)[number];
const templates = {
  fr: fr.apiSms,
  ar: ar.apiSms,
  en: en.apiSms,
} as const;
type Locale = keyof typeof templates;
const KEYS: Record<Topic, "departure" | "deliveryFailed" | "delivered"> = {
  "sms.departure": "departure",
  "sms.failed": "deliveryFailed",
  "sms.delivered": "delivered",
};
const logger = new Logger("worker");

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
  const l: Locale = locale in templates ? (locale as Locale) : "fr";
  const key = final && topic === "sms.failed" ? "deliveryFailedFinal" : KEYS[topic];
  return templates[l][key]
    .replace("{tracking_number}", trackingNumber)
    .replace("{link}", link ?? "");
}

/**
 * One pass over the recipient SMS of the outbox, as the tracking SMS: the pass of `runOutboxPass` (3 tries); the phone, the number and the
 * language are read now through `core.sms_tracking_payload` (nothing for a closed account, R105); the failure SMS mints a fresh link of the
 * same lifetime as the tracking SMS's (R503: the recipient picks a new window there); the payload is emptied after the send or the last try.
 * Returns how many rows were closed.
 */
export async function runRecipientSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ order_id?: string }>(
    db,
    { topics: RECIPIENT_SMS_TOPICS, job: "sms_recipient", now, warn },
    async (row) => {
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
                sql`select core.recipient_retry_left(${row.payload.order_id}::uuid, ${DELIVERY_ATTEMPTS_MAX}::integer) as left`,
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
      const lang = found.locale in templates ? found.locale : "fr";
      return () =>
        sender.send(
          found.phone,
          recipientSmsText(
            topic,
            found.locale,
            found.tracking_number,
            token ? `${webUrl}/${lang}/d/${token}` : undefined,
            final,
          ),
        );
    },
  );
}
