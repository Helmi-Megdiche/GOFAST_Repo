import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db, Tx } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { recordJobError } from "../errors/app-errors.ts";
import { MailHeldError } from "../mail/not-sent.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

export const STAFF_INVITATION_TOPIC = "email.staffInvitation";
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
): Pick<Email, "subject" | "text" | "lang"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    lang,
    subject: t.subject,
    text: t.text
      .replace("{hours}", String(PROVISIONAL.staffInvitationHours))
      .replace("{link}", `${backofficeUrl}/${lang}/invitation#${token}`),
  };
}

const logger = new Logger("worker");

const isOpen = async (tx: Tx, token: string, at: Date): Promise<boolean> =>
  (await tx.execute(sql`select core.staff_invitation_sendable(${token}, ${at}) as open`)).rows[0]
    ?.open === true;

/**
 * ADM5: one pass over the invitations of the outbox, with the mechanics of `runOutboxPass` and the tries of
 * `PROVISIONAL.invitationTryAfterSeconds`; then the payload (the address and the token) is emptied to `{}`. Returns how many rows were closed.
 */
export async function runStaffInvitationEmails(
  db: Db,
  sender: EmailSender,
  backofficeUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ email?: string; locale?: string; token?: string }>(
    db,
    {
      topics: [STAFF_INVITATION_TOPIC],
      job: "staff_invitation",
      now,
      warn,
      tryAfterSeconds: PROVISIONAL.invitationTryAfterSeconds,
    },
    async (row) => {
      const { email, locale, token } = row.payload;
      // canceled, replaced or accepted since: the link is dead, the row is closed without an e-mail
      if (email && token && !(await db.withWorker((own) => isOpen(own, token, now())))) return null;
      return async () => {
        try {
          if (!email || !token) throw new Error("incomplete payload");
          await sender.send({
            to: email,
            kind: "invitation",
            ref: row.id,
            ...invitationEmail(locale ?? "fr", token, backofficeUrl),
          });
        } catch (error) {
          // the reason is not logged: it could hold the address or the link
          if (!(error instanceof MailHeldError)) {
            warn(
              JSON.stringify({ event: "worker_row_error", job: "staff_invitation", row: row.id }),
            );
            recordJobError(error, "staff_invitation");
          }
          throw error;
        }
      };
    },
  );
}
