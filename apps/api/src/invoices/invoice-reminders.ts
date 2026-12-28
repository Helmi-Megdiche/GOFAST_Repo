import { recordJobError } from "../errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { formatDate, formatMillimes } from "@fastgo/i18n/format";
import ar from "@fastgo/i18n/messages/ar.json" with { type: "json" };
import en from "@fastgo/i18n/messages/en.json" with { type: "json" };
import fr from "@fastgo/i18n/messages/fr.json" with { type: "json" };
import type { SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { MailHeldError, NotSentError } from "../mail/not-sent.ts";
import type { Email, EmailSender } from "../mail/sender.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";

/** PROVISIONAL (XA1, cahier silent): how often the worker looks, and the first pass after a start. */
export const INVOICE_REMINDERS_EVERY_MS = 15 * 60 * 1000;
export const INVOICE_REMINDERS_FIRST_MS = 2 * 60 * 1000;
/** PROVISIONAL (XA1): the most messages of one pass; the rest waits for the next one. */
const BATCH = 200;

const catalogs = { fr, ar, en } as const;
type Locale = keyof typeof catalogs;
const localeOf = (locale: string): Locale => (locale in catalogs ? (locale as Locale) : "fr");

/** What a reminder is about: the invoice, what is left of it, its due date (`YYYY-MM-DD`) and whether that day is past. */
export type ReminderAbout = {
  locale: string;
  number: string;
  dueMillimes: number;
  dueOn: string;
  overdue: boolean;
};

const fill = (text: string, about: ReminderAbout, link = ""): string => {
  const l = localeOf(about.locale);
  return (
    text
      .replace("{number}", about.number)
      .replace("{amount}", formatMillimes(about.dueMillimes, l))
      // Noon UTC is the same calendar day in Tunis.
      .replace("{date}", formatDate(`${about.dueOn}T12:00:00Z`, l))
      .replace("{link}", link)
  );
};

/** FIN-07: the SMS, in the account's language (R904). */
export function reminderSms(about: ReminderAbout): string {
  const t = catalogs[localeOf(about.locale)].apiSms;
  return fill(about.overdue ? t.invoiceReminderOverdue : t.invoiceReminderDueToday, about);
}

/** FIN-07: the e-mail, with a link to the merchant's statements. No fee, penalty or legal text (the cahier gives none). */
export function reminderEmail(
  about: ReminderAbout & { webUrl: string },
): Pick<Email, "subject" | "text" | "lang"> {
  const l = localeOf(about.locale);
  const t = catalogs[l].apiEmail.invoiceReminder[about.overdue ? "overdue" : "dueToday"];
  const link = `${about.webUrl}/${l}/pro/releves`;
  return { lang: l, subject: fill(t.subject, about), text: fill(t.text, about, link) };
}

/** From 09:00 (included) to 18:00 (excluded) in Tunis. */
const sendingHour = (at: Date): boolean => {
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Tunis",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(at),
  );
  return (
    hour >= PROVISIONAL.invoiceReminderHours.from && hour < PROVISIONAL.invoiceReminderHours.to
  );
};

type Claimed = {
  id: string;
  channel: "email" | "sms";
  address: string;
  locale: string;
  number: string;
  due_millimes: string;
  due_on: string;
  overdue: boolean;
};

const logger = new Logger("worker");

/**
 * One pass of the invoice reminders (FIN-07, migration 0130, login `fastgo_worker`): queues the steps reached, then claims, sends and
 * records one message at a time. The claim is committed before the send: a crash after it never sends twice (at most once), and only a
 * `NotSentError` is tried again. A `MailHeldError` counts no try and ends the e-mails of the pass; the SMS still leave. Nothing of a
 * failure is logged but the row id (it could hold an address). Returns how many messages left.
 */
export async function runInvoiceReminders(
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
  if (!sendingHour(start)) return 0;
  const at = start.toISOString();
  await db.withWorker((tx) =>
    tx.execute(sql`select gestion.invoice_reminders_queue(${at}::timestamptz)`),
  );
  let sent = 0;
  let emailsHeld = false;
  for (let n = 0; n < BATCH; n++) {
    if (stopping() || !sendingHour(now())) break;
    const row = await db.withWorker(async (tx) => {
      // one claim at a time: two passes at once would each skip the rows the other has locked, find nothing and both stop
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('gestion.invoice_reminder_claim', 0))`,
      );
      return (
        await tx.execute(
          sql`select * from gestion.invoice_reminder_claim(${at}::timestamptz, ${now().toISOString()}::timestamptz, ${!emailsHeld})`,
        )
      ).rows[0] as Claimed | undefined;
    });
    if (!row) break;
    const about: ReminderAbout = {
      locale: row.locale,
      number: row.number,
      dueMillimes: Number(row.due_millimes),
      dueOn: row.due_on,
      overdue: row.overdue,
    };
    let outcome: "sent" | "refused" | "unknown" | "held" = "sent";
    try {
      if (row.channel === "sms") await deps.sms.send(row.address, reminderSms(about));
      else
        await deps.mailer.send({
          to: row.address,
          kind: "notice",
          ref: row.id,
          ...reminderEmail({ ...about, webUrl: deps.webUrl }),
        });
    } catch (error) {
      if (error instanceof MailHeldError) {
        outcome = "held";
        // a held SMS says nothing about the e-mails
        if (row.channel === "email") emailsHeld = true;
      } else {
        outcome = error instanceof NotSentError ? "refused" : "unknown";
        warn(
          JSON.stringify({ event: "worker_send_failed", job: "invoice_reminders", row: row.id }),
        );
        recordJobError(error, "invoice_reminders");
      }
    }
    await db.withWorker((tx) =>
      tx.execute(
        sql`select gestion.invoice_reminder_done(${row.id}::uuid, ${outcome}, ${now().toISOString()}::timestamptz)`,
      ),
    );
    if (outcome === "sent") sent += 1;
  }
  return sent;
}
