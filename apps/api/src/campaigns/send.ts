import { recordJobError } from "../errors/app-errors.ts";
import { createHash } from "node:crypto";
import { randomToken } from "../auth/random-token.ts";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { SmsSender } from "../auth/sms.ts";
import { type Db, pgCode } from "../db/index.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "../mail/not-sent.ts";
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

const endSmsPause = (db: Db) =>
  db.withWorker((tx) => tx.execute(sql`delete from core.campaign_sms_pause`));

/**
 * Opens the next pause, unless another pass has just opened it. Staff are told at once of a quota or a refused account; of an outage only
 * when the pause is at its longest, and never for numbers the provider refuses one by one.
 */
async function pauseSms(db: Db, failure: unknown, at: Date, warn: WorkerWarn): Promise<void> {
  const { firstMs, maxMs } = PROVISIONAL.campaignSmsPause;
  const opened = (
    await db.withWorker((tx) =>
      tx.execute(sql`
        insert into core.campaign_sms_pause as p (pauses, paused_until)
          values (1, ${new Date(at.getTime() + firstMs).toISOString()}::timestamptz)
        on conflict (id) do update set pauses = p.pauses + 1,
          paused_until = ${at.toISOString()}::timestamptz
            + least(${firstMs}::float8 * power(2, least(p.pauses, 20)), ${maxMs}::float8) * interval '1 millisecond'
          where p.paused_until <= ${at.toISOString()}::timestamptz
        returning pauses`),
    )
  ).rows[0] as { pauses: number } | undefined;
  const atMax = !!opened && firstMs * 2 ** (opened.pauses - 1) >= maxMs;
  const oneMessage = failure instanceof NotSentError && !(failure instanceof MailHeldError);
  const reason =
    failure instanceof ProviderRefusal && failure.reason !== "busy"
      ? failure.reason
      : atMax && !oneMessage
        ? "down"
        : null;
  if (!reason) return;
  try {
    await db.withWorker((tx) =>
      tx.execute(sql`select core.sms_held_alert(${reason}, ${at.toISOString()}::timestamptz)`),
    );
  } catch (error) {
    warn(JSON.stringify({ event: "campaign_alert_error", code: pgCode(error) ?? "unknown" }));
  }
}

/**
 * One pass of the campaigns (BO-18, migration 0172, login `fastgo_worker`): prepares the queue, then claims, sends and records one
 * message at a time. The claim is committed before the send: a crash after it never sends twice (at most once), and only a
 * `NotSentError` is tried again. A `MailHeldError` counts no try; an e-mail one ends the e-mails of the pass. A held SMS, or
 * `campaignSmsFailuresInARow` SMS failures in a row, opens the pause of `core.campaign_sms_pause`: no SMS until it is over, then one
 * probe, whose failure opens a longer one. The e-mails go on. Nothing of a failure is logged but the row id. Returns how many messages
 * left.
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
  const pause = (
    await db.withWorker(async (tx) => {
      // a pause that ended a day ago is of another outage (nothing was left to probe with): the count starts again
      await tx.execute(
        sql`delete from core.campaign_sms_pause where paused_until < ${at}::timestamptz - interval '24 hours'`,
      );
      return tx.execute(sql`select paused_until from core.campaign_sms_pause`);
    })
  ).rows[0] as { paused_until: string } | undefined;
  let takeSms = !pause || start >= new Date(pause.paused_until);
  /** The pause is over: the next SMS tells whether the provider is back. */
  let probing = !!pause && takeSms;
  // an SMS provider that is down would otherwise use up a try of everyone
  let smsFailures = 0;
  for (let n = 0; n < BATCH; n++) {
    if (stopping() || !sendingHour(now())) break;
    // 16 random bytes: 22 characters. Only its hash is stored, at the claim.
    const token = randomToken(16);
    const row = await db.withWorker(async (tx) => {
      // one claim at a time: two passes at once would each skip the rows the other has locked, find nothing and both stop
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('core.campaign_claim', 0))`,
      );
      return (
        await tx.execute(
          sql`select * from core.campaign_claim(${at}::timestamptz, ${now().toISOString()}::timestamptz, ${!emailsHeld},
                ${takeSms}, ${offerTokenHash(token)}::bytea)`,
        )
      ).rows[0] as Claimed | undefined;
    });
    if (!row) break;
    const l = localeOf(row.locale);
    const link = `${deps.webUrl}/${l}/stop/${token}`;
    let outcome: "sent" | "refused" | "unknown" | "held" = "sent";
    let failure: unknown;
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
          // RFC 8058: the button of the mailbox, with the token of the same message
          unsubscribeUrl: `${deps.webUrl}/v1/offer-opt-outs/${token}`,
        } satisfies Email);
    } catch (error) {
      failure = error;
      if (error instanceof MailHeldError) {
        outcome = "held";
        if (row.channel === "email") emailsHeld = true;
      } else {
        outcome = error instanceof NotSentError ? "refused" : "unknown";
        warn(JSON.stringify({ event: "worker_send_failed", job: "campaigns", row: row.id }));
        if (outcome === "unknown") recordJobError(error, "campaigns"); // a refused address is not a fault of ours
      }
    }
    await db.withWorker((tx) =>
      tx.execute(
        sql`select core.campaign_done(${row.id}::uuid, ${outcome}, ${now().toISOString()}::timestamptz)`,
      ),
    );
    if (row.channel === "sms") {
      if (outcome === "sent") {
        smsFailures = 0;
        if (probing) await endSmsPause(db);
        probing = false;
      } else if (
        ++smsFailures >= PROVISIONAL.campaignSmsFailuresInARow ||
        probing ||
        outcome === "held"
      ) {
        takeSms = false;
        await pauseSms(db, failure, now(), warn);
      }
    }
    if (outcome === "sent") sent += 1;
  }
  return sent;
}
