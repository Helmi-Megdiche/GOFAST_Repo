import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { CODE_VALIDITY_MS } from "@fastgo/domain";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import { BUSY_CODES, type Db, pgCode } from "../db/index.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";

export const EMAIL_CODE_TOPIC = "email.code";
const MAX_ATTEMPTS = 3;
const templates = {
  fr: fr.apiEmail.emailCode,
  ar: ar.apiEmail.emailCode,
  en: en.apiEmail.emailCode,
} as const;

export function codeEmail(locale: string, code: string): Omit<Email, "to"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    subject: t.subject,
    text: t.text.replace("{code}", code).replace("{minutes}", String(CODE_VALIDITY_MS / 60_000)),
  };
}

type Row = {
  id: string;
  attempts: number;
  payload: {
    account_id?: string;
    email?: string;
    code?: string;
    locale?: string;
    expires_at?: string;
  };
};

const logger = new Logger("worker");
/** A database limit (#139): the pass stops and the next one retries. 57014 is a statement that ran too long. */
const LIMIT_CODES = new Set<string>([...BUSY_CODES, "57014"]);

/**
 * One pass over the e-mail codes of the outbox (#213), with the mechanics of runOrderEmails: a savepoint per row, a database limit
 * stops the pass, 3 tries, then the payload (the address and the code) is emptied to `{}`. An expired code, or one of an account closed
 * since (R105), is closed and emptied without sending. Returns how many rows were closed.
 */
export async function runEmailCodes(
  db: Db,
  sender: EmailSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const rows = (
      await tx.execute(sql`
        select id, attempts, payload from core.outbox
         where topic = ${EMAIL_CODE_TOPIC} and processed_at is null
         order by created_at limit 20 for update skip locked`)
    ).rows as Row[];
    let closed = 0;
    for (const row of rows) {
      const { account_id: account, email, code, locale, expires_at: expiresAt } = row.payload;
      let active: boolean | undefined;
      try {
        active = await tx.transaction(
          async (sp) =>
            (
              await sp.execute(
                sql`select core.account_is_active(${account ?? null}::uuid) as active`,
              )
            ).rows[0]?.active === true,
        );
      } catch (error) {
        const pg = pgCode(error) ?? "unknown";
        if (LIMIT_CODES.has(pg)) {
          warn(JSON.stringify({ event: "worker_db_limit", job: "email_code", code: pg }));
          break;
        }
        // the message is not logged: it could hold an address
        warn(
          JSON.stringify({
            event: "worker_row_error",
            job: "email_code",
            row: row.id,
            code: pg,
          }),
        );
      }
      let done = false;
      if (active !== undefined) {
        if (!active || !expiresAt || Date.parse(expiresAt) <= now().getTime()) done = true;
        else {
          try {
            if (!email || !code) throw new Error("incomplete payload");
            await sender.send({ to: email, ...codeEmail(locale ?? "fr", code) });
            done = true;
          } catch {
            // the reason is not logged: it could hold the address or the code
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
