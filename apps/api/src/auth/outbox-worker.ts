import { CODE_VALIDITY_MS } from "@fastgo/domain";
import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import { runOutboxPass } from "../db/outbox-pass.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import type { Purpose } from "./phone-check.ts";
import { codeText, type SmsKind, type SmsSender } from "./sms.ts";

export const SMS_TOPIC = "sms.code";

/**
 * SEC1: what each code counts as. `code` (the reserve) goes to the holder of an account or of an open driver registration. A sign-up, a guest
 * order, the Google phone step and the join page (SEC2) never do, whatever the phone is. For `unlessKnown`, only when the phone has no account.
 * Every purpose is listed: a new one does not compile until it has its place. `emailConfirm` is not an SMS.
 */
const COUNTS_AS: Record<Exclude<Purpose, "emailConfirm">, SmsKind | { unlessKnown: SmsKind }> = {
  signUp: "newPhoneCode",
  order: "newPhoneCode",
  googlePhone: "newPhoneCode",
  teamJoin: "newPhoneCode",
  appSignIn: { unlessKnown: "newPhoneCode" },
  customerPhone: { unlessKnown: "callerCode" },
  reset: "code",
  googleLink: "code",
  accountClose: "code",
  driverRegistration: "code",
};
/** A purpose that is missing or not in the list never uses the reserve. */
const countsAs = (purpose: string | undefined) =>
  purpose !== undefined && Object.hasOwn(COUNTS_AS, purpose)
    ? COUNTS_AS[purpose as keyof typeof COUNTS_AS]
    : "newPhoneCode";

const logger = new Logger("worker");

/**
 * One pass over the SMS rows of the outbox, with the mechanics of `runOutboxPass`: a transaction a row, 3 tries, then the payload is
 * emptied to `{}` (the policy of 0006 refuses a processed row that still holds a payload): the table keeps no code and no phone.
 * A code that waited longer than it lives is closed without sending. Returns how many rows were closed.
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
    // #733: a code can wait (the day's ceiling, the provider): past its life it is dropped, so that dead codes never take the places
    // of new ones. Both times are the database's.
    const stale = await db.withWorker(
      async (own) =>
        (
          await own.execute(
            sql`select created_at <= now() - make_interval(secs => ${CODE_VALIDITY_MS / 1000}) as stale
                  from core.outbox where id = ${row.id}`,
          )
        ).rows[0]?.stale === true,
    );
    if (stale) return null;
    const as = countsAs(purpose);
    let kind = typeof as === "string" ? as : as.unlessKnown;
    if (typeof as !== "string") {
      // Read here and not by the route, whose answer and time must not depend on it.
      const known = await db.withWorker(
        async (own) =>
          (await own.execute(sql`select core.phone_has_account(${phone ?? null}) as known`)).rows[0]
            ?.known === true,
      );
      if (known) kind = "code";
    }
    return async () => {
      if (!phone || !code) throw new Error("incomplete payload");
      const minutes = CODE_VALIDITY_MS / 60_000;
      const text = codeText(locale ?? "fr", code, minutes, purpose);
      await sender.send(phone, text, row.id, kind);
    };
  });
}
