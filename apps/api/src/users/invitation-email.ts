import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const STAFF_INVITATION_TOPIC = "email.staffInvitation";
/**
 * Provisional. When each try is due, in seconds since the row was created: the n-th entry once n tries have failed, so a mail outage
 * of up to 2 h does not lose an invitation. After the last one the row is closed.
 */
const TRY_AFTER_SECONDS = [0, 30, 120, 600, 1800, 3600, 7200];
const templates = {
  fr: fr.apiEmail.staffInvitation,
  ar: ar.apiEmail.staffInvitation,
  en: en.apiEmail.staffInvitation,
} as const;

/** The token rides in the fragment: no server, proxy or log sees it. */
export function invitationEmail(
  locale: string,
  token: string,
  backofficeUrl: string,
): Omit<Email, "to"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    subject: t.subject,
    text: t.text
      .replace("{hours}", String(PROVISIONAL.staffInvitationHours))
      .replace("{link}", `${backofficeUrl}/${lang}/invitation#${token}`),
  };
}

type Row = {
  id: string;
  attempts: number;
  payload: { email?: string; locale?: string; token?: string };
};

const logger = new Logger("worker");

/**
 * ADM5: one pass over the invitations of the outbox, as runSmsOutbox: after a send, or after the last failed try, the payload (the address and
 * the token) is emptied to `{}`. Returns how many rows were closed.
 */
export async function runStaffInvitationEmails(
  db: Db,
  sender: EmailSender,
  backofficeUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  const delays = sql.raw(`array[${TRY_AFTER_SECONDS.join(",")}]`);
  return db.withWorker(async (tx) => {
    // only due rows, so that waiting ones never take the 20 places; a first try is always due (no clock skew with the database)
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${STAFF_INVITATION_TOPIC} and processed_at is null
           and (attempts = 0 or created_at + make_interval(secs => (${delays})[attempts + 1]) <= ${now()})
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      let sent = false;
      try {
        const { email, locale, token } = row.payload;
        if (!email || !token) throw new Error("incomplete payload");
        await sender.send({ to: email, ...invitationEmail(locale ?? "fr", token, backofficeUrl) });
        sent = true;
      } catch {
        // the reason is not logged: it could hold the address or the link
        warn(JSON.stringify({ event: "worker_row_error", job: "staff_invitation", row: row.id }));
      }
      const attempts = row.attempts + 1;
      if (sent || attempts >= TRY_AFTER_SECONDS.length) {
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
