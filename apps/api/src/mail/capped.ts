import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DailyCap } from "../send-cap/daily-cap.ts";
import { MailHeldError } from "./not-sent.ts";
import { type Email, EmailSender } from "./sender.ts";

const logger = new Logger("worker");
/** The kinds that also have a share of their own. */
const OWN_SHARE: Partial<Record<Email["kind"], readonly [number, number]>> = {
  receipt: PROVISIONAL.emailReceiptShare,
  campaign: PROVISIONAL.emailCampaignShare,
};

/**
 * Stops before the provider's limit of e-mails a day (CLX4, `DailyCap`): past it the provider may accept a message and hold it in its
 * own queue, so a sign-in code would arrive too late with no error. The count is `core.email_sends`.
 */
export class CappedEmailSender extends EmailSender {
  private readonly cap: DailyCap<Email["kind"]>;

  constructor(
    db: Db,
    private readonly inner: EmailSender,
    options: { dailyLimit: number },
    now: () => Date = () => new Date(),
    warn: WorkerWarn = (line) => logger.warn(line),
  ) {
    super();
    this.cap = new DailyCap(
      db,
      {
        table: "core.email_sends",
        name: "email",
        dailyLimit: options.dailyLimit,
        share: PROVISIONAL.emailShare,
        ownShare: OWN_SHARE,
        codes: ["code"],
        quiet: Object.keys(OWN_SHARE) as Email["kind"][],
        pause: PROVISIONAL.emailPause,
        alert: (reason, at) => sql`select core.email_held_alert(${reason}, ${at}::timestamptz)`,
        full: () => new MailHeldError("daily e-mail limit reached"),
      },
      now,
      warn,
    );
  }

  override send(email: Email): Promise<void> {
    return this.cap.deliver(email.kind, () => this.inner.send(email));
  }
}
