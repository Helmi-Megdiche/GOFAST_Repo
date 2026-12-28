import { CODE_VALIDITY_MS } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { codeText, type SmsSender } from "./sms.ts";

export const SMS_TOPIC = "sms.code";

const logger = new Logger("worker");

/**
 * One pass over the SMS rows of the outbox, with the mechanics of `runOutboxPass`: a transaction a row, 3 tries, then the payload is
 * emptied to `{}` (the policy of 0006 refuses a processed row that still holds a payload): the table keeps no code and no phone.
 * A code past its validity is closed and emptied without sending (R102): after a hold of the provider, old codes never leave ahead of a
 * fresh one. Returns how many rows were closed.
 */
export async function runSmsOutbox(
  db: Db,
  sender: SmsSender,
  now: () => Date = () => new Date(),
  warn: WorkerWarn = (line) => logger.warn(line),
): Promise<number> {
  type Payload = {
    phone?: string;
    code?: string;
    locale?: string;
    purpose?: string;
    skip?: boolean;
  };
  return runOutboxPass<Payload>(db, { topics: [SMS_TOPIC], job: "sms", now, warn }, async (row) => {
    const { phone, code, locale, purpose, skip } = row.payload;
    // Nothing to send (a reset code for a phone with no account): the row is closed and emptied.
    if (skip === true) return null;
    if (row.created_ms + CODE_VALIDITY_MS <= now().getTime()) return null;
    return async () => {
      if (!phone || !code) throw new Error("incomplete payload");
      const minutes = CODE_VALIDITY_MS / 60_000;
      await sender.send(phone, codeText(locale ?? "fr", code, minutes, purpose), row.id);
    };
  });
}
