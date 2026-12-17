import { createHash, randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { SmsSender } from "../auth/sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const TRACKING_SMS_TOPIC = "sms.tracking";
const MAX_ATTEMPTS = 3;
const templates = {
  fr: fr.apiSms.tracking,
  ar: ar.apiSms.tracking,
  en: en.apiSms.tracking,
} as const;

type Row = { id: string; attempts: number; payload: { order_id?: string } };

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
/** A database limit (#139): the pass stops and the next one retries. 57014 is a statement that ran too long. */
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

/**
 * One pass over the tracking SMS of the outbox. The row holds a template key, the order and the language; the phone and
 * the number are read now, through `core.sms_tracking_payload` (nothing for a closed account, R105). After a send, or
 * after the last failed try, the payload is emptied. Returns how many rows were closed.
 *
 * #188: each row runs in its own savepoint. A database error on one row is rolled back to that savepoint, so the
 * transaction stays usable and the rows already sent stay marked (before, the aborted transaction rolled the whole
 * pass back and those SMS were sent again). A database limit (55P03 lock not given in time, 40P01, 57014) stops the
 * pass without counting a try: the rows before it are kept, the next pass retries, and the #139 line is written. Any
 * other database error is logged once for that row and counts a try, like a failed send.
 */
export async function runTrackingSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${TRACKING_SMS_TOPIC} and processed_at is null
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      let found:
        { p: { phone: string; tracking_number: string; locale: string } | null } | undefined;
      let token = "";
      try {
        found = await tx.transaction(async (sp) => {
          const got = (
            await sp.execute(
              sql`select core.sms_tracking_payload(${row.payload.order_id ?? null}::uuid) as p`,
            )
          ).rows[0] as typeof found;
          if (got?.p) {
            // SUI-02: a retry mints a new token (the old one stays valid until its cap); the token is never logged
            token = mintRecipientToken();
            const expires = new Date(now().getTime() + PROVISIONAL.recipientLinkDays * 86_400_000);
            await sp.execute(
              sql`select core.mint_recipient_link(${row.payload.order_id}::uuid, ${hashOf(token)}, ${expires}::timestamptz)`,
            );
          }
          return got;
        });
      } catch (error) {
        const code = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(code)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "sms", code }));
          break;
        }
        // the message is not logged: it could hold a phone
        warn(JSON.stringify({ event: "worker_row_error", job: "sms", row: row.id, code }));
      }
      let done = false;
      if (found !== undefined) {
        if (!found.p)
          done = true; // nothing to send (a closed account): the row is closed and emptied
        else {
          try {
            await sender.send(
              found.p.phone,
              trackingText(found.p.locale, found.p.tracking_number, webUrl, token),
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
