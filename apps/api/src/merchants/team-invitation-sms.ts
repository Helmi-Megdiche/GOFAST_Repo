import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/ar";
import en from "@fastgo/i18n/en";
import fr from "@fastgo/i18n/fr";
import type { SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import { smsLocale, type WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

/** SEC2 (PRO-01): the outbox topic of the invitation SMS. The row holds the id of the invitation only, or `skip` (SEC9). */
export const TEAM_INVITATION_SMS_TOPIC = "sms.teamInvitation";
const templates = {
  fr: fr.apiSms.teamInvitation,
  ar: ar.apiSms.teamInvitation,
  en: en.apiSms.teamInvitation,
} as const;
const logger = new Logger("worker");

/**
 * The company wrote its own name: in an SMS it is one short line that no phone reads as a link. A dot between two characters gets a
 * space, and the control characters and the marks of an address go.
 */
export function smsCompanyName(name: string): string {
  const line = name
    .replace(/[\p{C}\p{Zl}\p{Zp}<>\\/:@]/gu, " ")
    .replace(/[.\u3002\uFF0E\uFF61](?=\S)/gu, ". ")
    .replace(/\s+/g, " ")
    .trim();
  const max = PROVISIONAL.smsCompanyNameMax;
  const letters = [...line];
  return letters.length > max
    ? `${letters
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : line;
}

/** The link is the same for everyone: the join page asks for the phone and proves it with a code. */
export function teamInvitationSmsText(locale: string, company: string, webUrl: string): string {
  const lang = smsLocale(locale);
  // functions: a `$` in a name is not a pattern
  return templates[lang]
    .replace("{link}", () => `${webUrl}/${lang}/rejoindre`)
    .replace("{company}", () => smsCompanyName(company));
}

/** One pass over the invitation SMS of the outbox (`runOutboxPass`): nothing for an invitation canceled, accepted or expired since. */
export async function runTeamInvitationSms(
  db: Db,
  sender: SmsSender,
  webUrl: string,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  return runOutboxPass<{ invitation_id?: string; skip?: boolean }>(
    db,
    { topics: [TEAM_INVITATION_SMS_TOPIC], job: "sms_team_invitation", now, warn },
    async (row) => {
      // SEC9: the phone already has an account; the row is closed like a sent one.
      if (row.payload.skip === true) return null;
      const { p } = await db.withWorker(
        async (own) =>
          (
            await own.execute(
              sql`select core.sms_team_invitation_payload(${row.payload.invitation_id ?? null}::uuid, ${now().toISOString()}::timestamptz) as p`,
            )
          ).rows[0] as { p: { phone: string; locale: string; company_name: string } | null },
      );
      if (!p) return null;
      const text = teamInvitationSmsText(p.locale, p.company_name, webUrl);
      return () => sender.send(p.phone, text, row.id, "notice");
    },
  );
}

/** Deletes the invitations past their date (the policy of 0214 shows the worker nothing else). Returns how many. */
export async function purgeTeamInvitations(
  db: Db,
  now: () => Date = () => new Date(),
): Promise<number> {
  return db.withWorker(async (tx) => {
    const r = await tx.execute(
      sql`delete from core.team_invitations where expires_at <= ${now().toISOString()}::timestamptz returning id`,
    );
    return r.rows.length;
  });
}
