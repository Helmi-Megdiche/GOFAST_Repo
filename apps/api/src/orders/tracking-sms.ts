import { createHash } from "node:crypto";
import { randomToken } from "../auth/random-token.ts";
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
  const lang = smsLocale(locale);
  return templates[lang]
    .replace("{tracking_number}", trackingNumber)
    .replace("{link}", recipientLink(lang, webUrl, token));
}

/** The language of a message: one of the three of the catalogs, else French. */
export const smsLocale = (locale: string): keyof typeof templates =>
  locale in templates ? (locale as keyof typeof templates) : "fr";
/** SUI-02: the recipient's personal link. */
export const recipientLink = (locale: string, webUrl: string, token: string): string =>
  `${webUrl}/${smsLocale(locale)}/d/${token}`;

/** SUI-02, R406: a token of 16 random bytes in 22 base64url characters; the database keeps only its sha256 hex. */
export const mintRecipientToken = (): string => randomToken(16);
export const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** What the job writes: one line per database failure, with the job, the row and the Postgres code only (never a phone or a text). */
export type WorkerWarn = (line: string) => void;
const logger = new Logger("worker");

/**
 * The tracking notice of one outbox row, for SMS and WhatsApp alike (SUI-07): the phone and the number are read now, through
 * `core.sms_tracking_payload`, and a link is minted, in a transaction of its own. Null = nothing to send (a closed account, R105).
 */
export async function prepareTrackingSms(
  db: Db,
  row: NoticeRow,
  webUrl: string,
  now: () => Date,
): Promise<Notice | null> {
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
  if (!found) return null;
  return {
    phone: found.phone,
    template: "tracking",
    locale: smsLocale(found.locale),
    params: {
      tracking_number: found.tracking_number,
      link: recipientLink(found.locale, webUrl, token),
    },
    text: trackingText(found.locale, found.tracking_number, webUrl, token),
  };
}

/**
 * One pass over the tracking SMS of the outbox. The row holds a template key, the order and the language; the phone and
 * the number are read at send time (`prepareTrackingSms`). After a send, or after the last failed try, the payload is
 * emptied. Returns how many rows were closed.
 *
 * The rows, their locks, the errors and the three tries are those of `runOutboxPass` (#188, GH-335).
 */
export async function runTrackingSms(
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
    { topics: [TRACKING_SMS_TOPIC], job: "sms", now, warn, afterWhatsapp },
    async (row) => {
      const notice = await prepareTrackingSms(db, row, webUrl, now);
      // nothing to send (a closed account): the row is closed and emptied
      if (!notice) return null;
      return () => sender.send(notice.phone, notice.text, row.id, "notice");
    },
  );
}
