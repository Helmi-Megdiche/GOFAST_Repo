import { createHash, randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { SmsSender } from "../auth/sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const TRACKING_SMS_TOPIC = "sms.tracking";
const templates = {
  fr: fr.apiSms.tracking,
  ar: ar.apiSms.tracking,
  en: en.apiSms.tracking,
} as const;

/**
 * The text of the tracking SMS: the number and the link are the same in the three languages (R904). SUI-02: the link is the recipient's personal
 * link, `/{lang}/d/{token}` (the token is a bearer secret: it is in the SMS and nowhere else).
 */
export function trackingText(
  locale: string,
  trackingNumber: string,
  webUrl: string,
  token: string,
): string {
  const t = templates[locale as keyof typeof templates] ?? templates.fr;
  const lang = locale in templates ? locale : "fr";
  return t
    .replace("{tracking_number}", trackingNumber)
    .replace("{link}", `${webUrl}/${lang}/d/${token}`);
}

/** SUI-02, R406: a token of 16 random bytes in 22 base64url characters; the database keeps only its sha256 hex. */
export const mintRecipientToken = (): string => randomBytes(16).toString("base64url");
export const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What the job writes: one line per database failure, with the job, the row and the Postgres code only (never a phone or a text). */
export type WorkerWarn = (line: string) => void;
const logger = new Logger("worker");

/**
 * One pass over the tracking SMS of the outbox. The row holds a template key, the order and the language; the phone and
 * the number are read now, through `core.sms_tracking_payload` (nothing for a closed account, R105). After a send, or
 * after the last failed try, the payload is emptied. Returns how many rows were closed.
 *
 * The rows, their locks, the errors and the three tries are those of `runOutboxPass` (#188, GH-335).
 */
export async function runTrackingSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ order_id?: string }>(
    db,
    { topics: [TRACKING_SMS_TOPIC], job: "sms", now, warn },
    async (row) => {
      // committed before the send: the order's lock ends here, with the minted link kept (GH-335)
      const { found, token } = await db.withWorker(async (own) => {
        const got = (
          await own.execute(
            sql`select core.sms_tracking_payload(${row.payload.order_id ?? null}::uuid) as p`,
          )
        ).rows[0] as { p: { phone: string; tracking_number: string; locale: string } | null };
        let token = "";
        if (got.p) {
          // SUI-02: a retry mints a new token (the old one stays valid until its cap); the token is never logged
          token = mintRecipientToken();
          const expires = new Date(now().getTime() + PROVISIONAL.recipientLinkDays * 86_400_000);
          await own.execute(
            sql`select core.mint_recipient_link(${row.payload.order_id}::uuid, ${hashOf(token)}, ${expires}::timestamptz)`,
          );
        }
        return { found: got.p, token };
      });
      // nothing to send (a closed account): the row is closed and emptied
      if (!found) return null;
      return () =>
        sender.send(found.phone, trackingText(found.locale, found.tracking_number, webUrl, token));
    },
  );
}
