import { Logger } from "@nestjs/common";
import { sql } from "drizzle-orm";
import { type Db, pgCode } from "../db/index.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";
import { PROVISIONAL } from "../provisional.ts";
import { MailHeldError, NotSentError, ProviderRefusal } from "./not-sent.ts";
import { type Email, EmailSender } from "./sender.ts";

const DAY_MS = 24 * 60 * 60_000;
const logger = new Logger("worker");
/** The kinds that also have a share of their own. */
const OWN_SHARE: Partial<Record<Email["kind"], readonly [number, number]>> = {
  receipt: PROVISIONAL.emailReceiptShare,
  campaign: PROVISIONAL.emailCampaignShare,
};

/**
 * Counts the e-mails itself and stops before the day's limit: past it the provider may accept a message and hold it in its own queue, so
 * a sign-in code would arrive too late with no error. A rolling 24 hours (plus a minute), as the hour of its reset is not documented.
 * A send takes its place in `core.email_sends` before it leaves and gives it back when nothing left.
 *
 * The pause after a failure is kept in memory: each worker process has its own. The count is in the database, shared by all.
 */
export class CappedEmailSender extends EmailSender {
  private pausedUntil = 0;
  /** A code lives 5 minutes: it waits a shorter pause, and its try tells whether the provider is back. */
  private codePausedUntil = 0;
  private failures = 0;

  constructor(
    private readonly db: Db,
    private readonly inner: EmailSender,
    private readonly options: { dailyLimit: number },
    private readonly now: () => Date = () => new Date(),
    private readonly warn: WorkerWarn = (line) => logger.warn(line),
  ) {
    super();
  }

  override async send(email: Email): Promise<void> {
    const startedAt = this.now().getTime();
    if (startedAt < (email.kind === "code" ? this.codePausedUntil : this.pausedUntil))
      throw new MailHeldError("e-mails paused");
    // a claim that fails left nothing either: an error of unknown outcome would give a reminder up for good (FIN-07)
    const id = await this.claim(email.kind).catch((error: unknown) => {
      this.report("claim", error);
      throw new MailHeldError("e-mail count unavailable");
    });
    if (!id) {
      // no pause: a kind with a larger share may still pass
      // FE-06, BO-18: a kind with a share of its own must not raise the day's one alert, nor use it up before a real one
      if (!(email.kind in OWN_SHARE)) await this.alert("quota");
      throw new MailHeldError("daily e-mail limit reached");
    }
    try {
      await this.inner.send(email);
    } catch (error) {
      // an error of unknown outcome keeps its place: the message may have left
      if (error instanceof NotSentError) await this.release(id);
      const { firstMs, maxMs, refusedMs } = PROVISIONAL.emailPause;
      if (error instanceof ProviderRefusal && error.reason !== "busy") {
        this.pause(refusedMs);
        await this.alert(error.reason);
      } else if (error instanceof ProviderRefusal || !(error instanceof NotSentError)) {
        // the failures of one moment, or a code tried during the pause, make it no longer
        if (startedAt < this.pausedUntil) this.pause(firstMs, true);
        else {
          const ms = Math.min(firstMs * 2 ** this.failures++, maxMs);
          this.pause(ms);
          if (ms === maxMs) await this.alert("down");
        }
      }
      throw error;
    }
    this.failures = 0;
    this.pausedUntil = 0;
    this.codePausedUntil = 0;
  }

  private pause(ms: number, codesOnly = false): void {
    const at = this.now().getTime();
    this.codePausedUntil = at + Math.min(ms, PROVISIONAL.emailPause.firstMs);
    if (!codesOnly) this.pausedUntil = Math.max(this.pausedUntil, at + ms);
  }

  /** Takes a place under the limit and commits it, or returns nothing when the kind's share is full. */
  private claim(kind: Email["kind"]): Promise<string | undefined> {
    const [part, of] = PROVISIONAL.emailShare[kind];
    const allowed = Math.floor((this.options.dailyLimit * part) / of);
    const share = OWN_SHARE[kind];
    const own = share && Math.floor((this.options.dailyLimit * share[0]) / share[1]);
    return this.db.withWorker(async (tx) => {
      // one claim at a time, so that two senders never both take the last place
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('core.email_sends', 0))`);
      const at = this.now().getTime();
      const before = (ms: number) => new Date(at - ms).toISOString();
      await tx.execute(
        sql`delete from core.email_sends where sent_at < ${before(2 * DAY_MS)}::timestamptz`,
      );
      const used = (
        await tx.execute(
          sql`select count(*) as n, count(*) filter (where kind = ${kind}) as of_kind
                from core.email_sends where sent_at > ${before(DAY_MS + 60_000)}::timestamptz`,
        )
      ).rows[0]!;
      if (Number(used.n) >= allowed) return undefined;
      if (own !== undefined && Number(used.of_kind) >= own) return undefined;
      return (
        await tx.execute(
          sql`insert into core.email_sends (kind, sent_at) values (${kind}, ${before(0)}::timestamptz) returning id`,
        )
      ).rows[0]!.id as string;
    });
  }

  /** The two below never hide the error of the send: a failure here is one line with the database's code. */
  private async release(id: string): Promise<void> {
    await this.quietly("release", sql`delete from core.email_sends where id = ${id}`);
  }

  private async alert(reason: "quota" | "refused" | "down"): Promise<void> {
    await this.quietly(
      "alert",
      sql`select core.email_held_alert(${reason}, ${this.now().toISOString()}::timestamptz)`,
    );
  }

  private async quietly(step: string, statement: ReturnType<typeof sql>): Promise<void> {
    try {
      await this.db.withWorker((tx) => tx.execute(statement));
    } catch (error) {
      this.report(step, error);
    }
  }

  private report(step: string, error: unknown): void {
    this.warn(JSON.stringify({ event: "email_cap_error", step, code: pgCode(error) ?? "unknown" }));
  }
}
