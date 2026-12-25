import { createHash, randomBytes } from "node:crypto";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { MailHeldError, NotSentError } from "../mail/not-sent.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

/** PROVISIONAL (YB1, cahier silent): how often the worker looks, and the first pass after a start. */
export const CAMPAIGNS_EVERY_MS = 5 * 60 * 1000;
export const CAMPAIGNS_FIRST_MS = 2 * 60 * 1000;
/** PROVISIONAL (YB1): the most messages of one pass; the rest waits for the next one. */
const BATCH = 200;

const catalogs = { fr, ar, en } as const;
type Locale = keyof typeof catalogs;
const localeOf = (locale: string): Locale => (locale in catalogs ? (locale as Locale) : "fr");

/** What the database keeps of a way out: the hash of its token. */
export const offerTokenHash = (token: string): Buffer =>
  createHash("sha256").update(token).digest();

type Claimed = {
  id: string;
  channel: "email" | "sms";
  address: string;
  locale: string;
  sms: Record<Locale, string> | null;
  email: Record<Locale, { subject: string; body: string }> | null;
};

/**
 * The way out, after the text of the staff. That text is never a template: only the catalog's line is filled, with a function so that
 * nothing in the link is read as a pattern.
 */
const withWayOut = (text: string, wayOut: string, link: string, gap: string): string =>
  `${text}${gap}${wayOut.replace("{link}", () => link)}`;

const logger = new Logger("worker");

/** From 09:00 (included) to 18:00 (excluded) in Tunis. */
const sendingHour = (at: Date): boolean => {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Tunis",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(at),
  );
  return hour >= PROVISIONAL.campaignHours.from && hour < PROVISIONAL.campaignHours.to;
};

/**
 * One pass of the campaigns (BO-18, migration 0172, login `fastgo_worker`): prepares the queue, then claims, sends and records one
 * message at a time. The claim is committed before the send: a crash after it never sends twice (at most once), and only a
 * `NotSentError` is tried again. A `MailHeldError` counts no try and ends the e-mails of the pass; the SMS still leave. After
 * `campaignSmsFailuresInARow` SMS failures in a row the pass sends no more SMS; the e-mails go on. Nothing of a failure is logged but
 * the row id. Returns how many messages left.
 */
export async function runCampaigns(
  db: Db,
  deps: {
    sms: Pick<SmsSender, "send">;
    mailer: Pick<EmailSender, "send">;
    webUrl: string;
  },
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
  stopping: () => boolean = () => false,
): Promise<number> {
  const start = now();
  const at = start.toISOString();
  await db.withWorker((tx) =>
    tx.execute(sql`select core.campaigns_prepare(${at}::timestamptz, ${sendingHour(start)})`),
  );
  let sent = 0;
  let emailsHeld = false;
  // an SMS provider that is down would otherwise use up a try of everyone
  let smsFailures = 0;
  for (let n = 0; n < BATCH; n++) {
    if (stopping() || !sendingHour(now())) break;
    // 16 random bytes: 22 characters. Only its hash is stored, at the claim.
    const token = randomBytes(16).toString("base64url");
    const row = await db.withWorker(async (tx) => {
      // one claim at a time: two passes at once would each skip the rows the other has locked, find nothing and both stop
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('core.campaign_claim', 0))`,
      );
      return (
        await tx.execute(
          sql`select * from core.campaign_claim(${at}::timestamptz, ${now().toISOString()}::timestamptz, ${!emailsHeld},
                ${smsFailures < PROVISIONAL.campaignSmsFailuresInARow}, ${offerTokenHash(token)}::bytea)`,
        )
      ).rows[0] as Claimed | undefined;
    });
    if (!row) break;
    const l = localeOf(row.locale);
    const link = `${deps.webUrl}/${l}/stop/${token}`;
    let outcome: "sent" | "refused" | "unknown" | "held" = "sent";
    try {
      if (row.channel === "sms")
        await deps.sms.send(
          row.address,
          withWayOut(row.sms![l], catalogs[l].apiSms.campaignOptOut, link, "\n"),
        );
      else
        await deps.mailer.send({
          to: row.address,
          kind: "campaign",
          ref: row.id,
          lang: l,
          subject: row.email![l].subject,
          text: withWayOut(row.email![l].body, catalogs[l].apiEmail.campaignOptOut, link, "\n\n"),
        } satisfies Email);
    } catch (error) {
      if (error instanceof MailHeldError) {
        outcome = "held";
        emailsHeld = true;
      } else {
        outcome = error instanceof NotSentError ? "refused" : "unknown";
        warn(JSON.stringify({ event: "worker_send_failed", job: "campaigns", row: row.id }));
      }
    }
    if (row.channel === "sms") smsFailures = outcome === "sent" ? 0 : smsFailures + 1;
    await db.withWorker((tx) =>
      tx.execute(
        sql`select core.campaign_done(${row.id}::uuid, ${outcome}, ${now().toISOString()}::timestamptz)`,
      ),
    );
    if (outcome === "sent") sent += 1;
  }
  return sent;
}
