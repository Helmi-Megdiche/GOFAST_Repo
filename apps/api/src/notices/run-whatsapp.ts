import { recordJobError } from "../errors/app-errors.ts";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { NotSentError } from "../mail/not-sent.ts";
import { prepareRecipientSms, RECIPIENT_SMS_TOPICS } from "../orders/recipient-sms.ts";
import { prepareSlotSms, SLOT_SMS_TOPIC } from "../orders/slot-sms.ts";
import { prepareTrackingSms, TRACKING_SMS_TOPIC, type WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import type { Notice, NoticeRow, WhatsappSender } from "./whatsapp.ts";

const MAX_ROWS = 20;
const logger = new Logger("worker");

/** A provider call that does not answer in `ms` is an unknown outcome, like any error that is not a `NotSentError`. */
async function within<T>(ms: number, call: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      call(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * SUI-07: WhatsApp first for the notices of the "Suivi" chapter, once per outbox row; the SMS jobs take a row this pass marks
 * `failed` (`runOutboxPass`, `afterWhatsapp`). No transaction is open while the provider is called: a row is claimed
 * (`waiting`) and committed first. A waiting row gets no SMS before `whatsapp_until`, past which the provider has dropped the
 * message; a worker stopped after the claim therefore ends in an SMS, not in two messages.
 *
 * First the reports of the waiting rows that are due, then the new rows. Returns how many rows were closed. The log holds
 * counts only.
 */
export async function runWhatsappPass(
  db: Db,
  sender: WhatsappSender,
  webUrl: string | undefined,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
  stopping: () => boolean = () => false,
): Promise<number> {
  const { validSeconds, marginSeconds, checkEverySeconds, timeoutMs } = PROVISIONAL.whatsapp;
  const later = (seconds: number) => new Date(now().getTime() + seconds * 1000);
  let closed = 0;
  let refused = 0;
  let undelivered = 0;

  // every write of an outcome holds only while the row still waits: another worker may have settled it
  const settle = async (id: string, set: ReturnType<typeof sql>): Promise<number> =>
    db.withWorker(
      async (tx) =>
        (
          await tx.execute(
            sql`update core.outbox set ${set} where id = ${id} and whatsapp_state = 'waiting' and processed_at is null returning id`,
          )
        ).rows.length,
    );
  const close = async (id: string) => {
    closed += await settle(
      id,
      sql`processed_at = ${now()}, payload = '{}'::jsonb, attempts = attempts + 1`,
    );
  };
  const fail = (id: string) => settle(id, sql`whatsapp_state = 'failed'`);

  // 1. the reports: the claim moves the next check forward, so a second worker does not ask for the same rows
  const due = await db.withWorker(
    async (tx) =>
      (
        await tx.execute(sql`
          with due as (
            select id from core.outbox
             where processed_at is null and whatsapp_state = 'waiting' and whatsapp_check_at <= ${now()}
             order by created_at, id limit ${MAX_ROWS} for update skip locked)
          update core.outbox o set whatsapp_check_at = ${later(checkEverySeconds)}
            from due where o.id = due.id
          returning o.id, o.whatsapp_until <= ${now()} as expired`)
      ).rows as { id: string; expired: boolean }[],
  );
  // asked together, so a provider that hangs costs one time limit; each row is settled by its own answer only
  const reports = await Promise.all(
    due.map(async (row) => {
      try {
        return { ...row, report: await within(timeoutMs, () => sender.state(row.id)) };
      } catch (error) {
        recordJobError(error, "whatsapp");
        // the reason is not logged: it could hold a phone. No answer: the row waits, or goes to SMS past its limit.
        return { ...row, report: "sent" as const };
      }
    }),
  );
  for (const { id, expired, report } of reports) {
    if (report === "delivered") await close(id);
    else if (report === "failed" || expired) undelivered += await fail(id);
  }

  // 2. the new rows, one claim each, so that a row is never claimed long before its send
  const topics: string[] = [
    SLOT_SMS_TOPIC,
    ...(webUrl ? [TRACKING_SMS_TOPIC, ...RECIPIENT_SMS_TOPICS] : []),
  ];
  const prepare = (row: NoticeRow): Promise<Notice | null> => {
    if (row.topic === SLOT_SMS_TOPIC) return prepareSlotSms(db, row);
    // the two other kinds are claimed only with a web address
    if (row.topic === TRACKING_SMS_TOPIC) return prepareTrackingSms(db, row, webUrl!, now);
    return prepareRecipientSms(db, row, webUrl!, now);
  };
  for (let i = 0; i < MAX_ROWS && !stopping(); i += 1) {
    // the first report is not asked before the send has ended or timed out
    const row = await db.withWorker(
      async (tx) =>
        (
          await tx.execute(sql`
            update core.outbox set whatsapp_state = 'waiting',
                   whatsapp_until = ${later(validSeconds + marginSeconds)}, whatsapp_check_at = ${later(checkEverySeconds)}
             where id = (
               select id from core.outbox
                where topic = any(${sql.param(topics)}::text[]) and processed_at is null and whatsapp_state is null
                  and attempts = 0 and created_at > ${later(-(validSeconds + marginSeconds))}
                order by created_at, id limit 1 for update skip locked)
            returning id, topic, payload`)
        ).rows[0] as (NoticeRow & { id: string }) | undefined,
    );
    if (!row) break;
    let notice: Notice | null;
    try {
      notice = await prepare(row);
    } catch {
      // the SMS job tries again and logs what fails
      await fail(row.id);
      continue;
    }
    if (!notice) {
      await close(row.id);
      continue;
    }
    const message = { ...notice, reference: row.id, validSeconds };
    try {
      await within(timeoutMs, () => sender.send(message));
    } catch (error) {
      if (error instanceof NotSentError) {
        refused += await fail(row.id);
        continue;
      }
      recordJobError(error, "whatsapp");
      // it may have left: the row waits for a report or its limit, and the provider gets no new row this pass
      break;
    }
    // accepted: the next pass may ask for the report
    await settle(row.id, sql`whatsapp_check_at = ${now()}`);
  }

  if (refused || undelivered)
    warn(JSON.stringify({ event: "worker_whatsapp_fallback", refused, undelivered }));
  return closed;
}
