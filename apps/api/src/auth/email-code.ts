import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { CODE_VALIDITY_MS } from "@fastgo/domain";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";

export const EMAIL_CODE_TOPIC = "email.code";
const templates = {
  fr: fr.apiEmail.emailCode,
  ar: ar.apiEmail.emailCode,
  en: en.apiEmail.emailCode,
} as const;

export function codeEmail(locale: string, code: string): Pick<Email, "subject" | "text" | "lang"> {
  const lang = locale in templates ? (locale as keyof typeof templates) : "fr";
  const t = templates[lang];
  return {
    lang,
    subject: t.subject,
    text: t.text.replace("{code}", code).replace("{minutes}", String(CODE_VALIDITY_MS / 60_000)),
  };
}

const logger = new Logger("worker");

/**
 * One pass over the e-mail codes of the outbox (#213), with the mechanics of `runOutboxPass`: a database limit
 * stops the pass, 3 tries, then the payload (the address and the code) is emptied to `{}`. An expired code, or one of an account closed
 * since (R105), is closed and emptied without sending. Returns how many rows were closed.
 */
export async function runEmailCodes(
  db: Db,
  sender: EmailSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{
    account_id?: string;
    email?: string;
    code?: string;
    locale?: string;
    expires_at?: string;
  }>(db, { topics: [EMAIL_CODE_TOPIC], job: "email_code", now, warn }, async (row) => {
    const { account_id: account, email, code, locale, expires_at: expiresAt } = row.payload;
    const active = await db.withWorker(
      async (own) =>
        (await own.execute(sql`select core.account_is_active(${account ?? null}::uuid) as active`))
          .rows[0]?.active === true,
    );
    if (!active || !expiresAt || Date.parse(expiresAt) <= now().getTime()) return null;
    return async () => {
      if (!email || !code) throw new Error("incomplete payload");
      await sender.send({
        to: email,
        kind: "code",
        ref: row.id,
        ...codeEmail(locale ?? "fr", code),
      });
    };
  });
}
