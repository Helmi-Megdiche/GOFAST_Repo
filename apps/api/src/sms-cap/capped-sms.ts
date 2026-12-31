import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { type SmsKind, SmsSender } from "../auth/sms.ts";
import type { Db } from "../db/index.ts";
import { SmsCapError } from "../mail/not-sent.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { DailyCap } from "../send-cap/daily-cap.ts";

const logger = new Logger("worker");

/**
 * #733: the platform's ceiling of SMS in 24 hours (`SMS_DAILY_LIMIT`, `core.sms_sends`), whatever causes them. Past a share a message
 * waits (`SmsCapError`, a `MailHeldError`: no try is counted), and operations is told once a day (`smsHeld`, reason `quota`), and
 * once more when codes to accounts are held (`accountCodesHeld`, SEC1); not for a campaign, whose smaller share is meant to fill.
 */
export class CappedSmsSender extends SmsSender {
  private readonly cap: DailyCap<SmsKind>;

  constructor(
    db: Db,
    private readonly inner: SmsSender,
    options: { dailyLimit: number },
    now: () => Date = () => new Date(),
    warn: WorkerWarn = (line) => logger.warn(line),
  ) {
    super();
    this.cap = new DailyCap<SmsKind>(
      db,
      {
        table: "core.sms_sends",
        name: "sms",
        dailyLimit: options.dailyLimit,
        share: PROVISIONAL.smsShare,
        ownShare: PROVISIONAL.smsOwnShare,
        reserve: { part: PROVISIONAL.smsReserve, for: ["code"] },
        codes: ["code", "newPhoneCode", "callerCode"],
        quiet: ["campaign"],
        pause: PROVISIONAL.smsPause,
        alert: (reason, at) => sql`select core.sms_held_alert(${reason}, ${at}::timestamptz)`,
        full: () => new SmsCapError("daily sms limit reached"),
      },
      now,
      warn,
    );
  }

  override send(phone: string, text: string, ref: string, kind: SmsKind): Promise<void> {
    return this.cap.deliver(kind, () => this.inner.send(phone, text, ref, kind));
  }

  override room(kind: SmsKind): Promise<boolean> {
    return this.cap.room(kind);
  }

  /** SEC1: for the worker's metrics. */
  used(): Promise<number> {
    return this.cap.used();
  }
}
