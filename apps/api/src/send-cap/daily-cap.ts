import { type SQL, sql } from "drizzle-orm";
import { type Db, pgCode } from "../db/index.ts";
import {
  MailHeldError,
  NotSentError,
  ProviderRefusal,
  type RefusalReason,
} from "../mail/not-sent.ts";
import type { WorkerWarn } from "../orders/tracking-sms.ts";

const DAY_MS = 24 * 60 * 60_000;

/** A part of the day's limit, as [numerator, denominator]. */
type Share = readonly [number, number];

/** What differs between the e-mails (CLX4) and the SMS (#733). */
export type CapRules<Kind extends string> = {
  /** The table that counts the sends (`kind`, `sent_at`), worker only. */
  table: "core.email_sends" | "core.sms_sends";
  /** For the log lines and the errors. */
  name: "email" | "sms";
  dailyLimit: number;
  /** The part of the day's limit that all the sends together may fill when this kind asks. */
  share: Record<Kind, Share>;
  /** The kinds that also have a share of their own. */
  ownShare: Partial<Record<Kind, Share>>;
  /** A part of the day's limit, rounded up, that only these kinds may use, whatever the shares of the others. */
  reserve?: { part: Share; for: readonly Kind[] };
  /** The kinds that live a few minutes: they wait the shorter pause. */
  codes: readonly Kind[];
  /** A full share of these kinds is routine: no alert for it. */
  quiet: readonly Kind[];
  /** How long nothing is tried after a failure (ms), as `PROVISIONAL.emailPause` says it. */
  pause: { refusedMs: number; firstMs: number; maxMs: number };
  /** `accountCodes`: a full limit, ours or the provider's, for the kinds of `reserve`, told apart from the other kinds (`quota`). */
  alert: (reason: "quota" | "accountCodes" | "refused" | "down", at: string) => SQL;
  /** What a full share throws. */
  full: () => MailHeldError;
};

/**
 * Counts the sends itself and stops before the day's limit. A rolling 24 hours (plus a minute), as the hour of the provider's reset is
 * not documented. A send takes its place in the table before it leaves and gives it back when nothing left.
 *
 * The pause after a failure is kept in memory: each worker process has its own. The count is in the database, shared by all.
 */
export class DailyCap<Kind extends string> {
  private pausedUntil = 0;
  /** A code lives 5 minutes: it waits a shorter pause, and its try tells whether the provider is back. */
  private codePausedUntil = 0;
  private failures = 0;
  /** Whether the pause is because the provider's quota is used up. */
  private quotaPause = false;

  constructor(
    private readonly db: Db,
    private readonly rules: CapRules<Kind>,
    private readonly now: () => Date,
    private readonly warn: WorkerWarn,
  ) {}

  async deliver(kind: Kind, send: () => Promise<void>): Promise<void> {
    const startedAt = this.now().getTime();
    if (this.paused(kind, startedAt)) {
      await this.reserveAlert(kind);
      throw new MailHeldError(`${this.rules.name} paused`);
    }
    // a claim that fails left nothing either: an error of unknown outcome would give a reminder up for good (FIN-07)
    const id = await this.claim(kind).catch((error: unknown) => {
      this.report("claim", error);
      throw new MailHeldError(`${this.rules.name} count unavailable`);
    });
    if (!id) {
      // no pause: a kind with a larger share may still pass
      await this.quotaAlert(kind);
      throw this.rules.full();
    }
    try {
      await send();
    } catch (error) {
      // an error of unknown outcome keeps its place: the message may have left
      if (error instanceof NotSentError) await this.release(id);
      const { firstMs, maxMs, refusedMs } = this.rules.pause;
      if (error instanceof ProviderRefusal && error.reason !== "busy") {
        this.pause(refusedMs);
        this.quotaPause = error.reason === "quota";
        // SEC1: a used-up quota holds every kind, so `quota` is always told: the tries of the kinds of `reserve` may renew the pause so
        // often that no other kind ever meets the refusal itself. Those kinds then have their own alert as well. `refused`, and `down`
        // below, keep one alert a day for all kinds: nothing leaves at all then, so there is nothing to tell apart.
        await this.alert(error.reason);
        await this.reserveAlert(kind);
      } else if (error instanceof ProviderRefusal || !(error instanceof NotSentError)) {
        // the failures of one moment, or a code tried during the pause, make it no longer; nor do they change its reason
        if (startedAt < this.pausedUntil) this.pause(firstMs, true);
        else {
          this.quotaPause = false;
          const ms = Math.min(firstMs * 2 ** this.failures++, maxMs);
          this.pause(ms);
          if (ms === maxMs) await this.alert("down");
        }
      }
      throw error;
    }
    this.failures = 0;
    this.quotaPause = false;
    this.pausedUntil = 0;
    this.codePausedUntil = 0;
  }

  /**
   * Whether a send of this kind would be taken now. Nothing is claimed: `deliver` still decides. For a job whose preparation writes
   * something, which must not happen again and again while its send is held.
   */
  async room(kind: Kind): Promise<boolean> {
    if (this.paused(kind, this.now().getTime())) return false;
    try {
      const free = await this.db.withWorker(async (tx) => this.hasPlace(tx, kind));
      if (!free) await this.quotaAlert(kind);
      return free;
    } catch (error) {
      this.report("room", error);
      return false;
    }
  }

  /** The part of the day's limit already used, from 0 to 1. */
  async used(): Promise<number> {
    const { n } = (
      await this.db.withWorker((tx) =>
        tx.execute(
          sql`select count(*) as n from ${sql.raw(this.rules.table)} where sent_at > ${this.before(DAY_MS + 60_000)}::timestamptz`,
        ),
      )
    ).rows[0]!;
    return Number(n) / this.rules.dailyLimit;
  }

  private paused(kind: Kind, at: number): boolean {
    return at < (this.rules.codes.includes(kind) ? this.codePausedUntil : this.pausedUntil);
  }

  private pause(ms: number, codesOnly = false): void {
    const at = this.now().getTime();
    this.codePausedUntil = at + Math.min(ms, this.rules.pause.firstMs);
    if (!codesOnly) this.pausedUntil = Math.max(this.pausedUntil, at + ms);
  }

  private before(ms: number): string {
    return new Date(this.now().getTime() - ms).toISOString();
  }

  private async hasPlace(
    tx: Parameters<Parameters<Db["withWorker"]>[0]>[0],
    kind: Kind,
  ): Promise<boolean> {
    const [part, of] = this.rules.share[kind];
    const own = this.rules.ownShare[kind];
    const used = (
      await tx.execute(
        sql`select count(*) as n, count(*) filter (where kind = ${kind}) as of_kind
              from ${sql.raw(this.rules.table)} where sent_at > ${this.before(DAY_MS + 60_000)}::timestamptz`,
      )
    ).rows[0]!;
    const { dailyLimit, reserve } = this.rules;
    if (Number(used.n) >= Math.floor((dailyLimit * part) / of)) return false;
    if (reserve && !reserve.for.includes(kind)) {
      const kept = Math.ceil((dailyLimit * reserve.part[0]) / reserve.part[1]);
      if (Number(used.n) >= dailyLimit - kept) return false;
    }
    return !own || Number(used.of_kind) < Math.floor((dailyLimit * own[0]) / own[1]);
  }

  /** Takes a place under the limit and commits it, or returns nothing when the kind's share is full. */
  private claim(kind: Kind): Promise<string | undefined> {
    const table = sql.raw(this.rules.table);
    return this.db.withWorker(async (tx) => {
      // one claim at a time, so that two senders never both take the last place
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${this.rules.table}, 0))`);
      await tx.execute(
        sql`delete from ${table} where sent_at < ${this.before(2 * DAY_MS)}::timestamptz`,
      );
      if (!(await this.hasPlace(tx, kind))) return undefined;
      return (
        await tx.execute(
          sql`insert into ${table} (kind, sent_at) values (${kind}, ${this.before(0)}::timestamptz) returning id`,
        )
      ).rows[0]!.id as string;
    });
  }

  private async quotaAlert(kind: Kind): Promise<void> {
    // FE-06, BO-18: such a kind must not raise the day's one alert, nor use it up before a real one
    if (this.rules.quiet.includes(kind)) return;
    await this.alert(this.fullReason(kind));
  }

  private fullReason(kind: Kind): "quota" | "accountCodes" {
    return this.rules.reserve?.for.includes(kind) ? "accountCodes" : "quota";
  }

  /** A send of a kind of `reserve` that the provider's used-up quota holds, refused by it or not tried during the pause. */
  private async reserveAlert(kind: Kind): Promise<void> {
    if (this.quotaPause && this.rules.reserve?.for.includes(kind)) await this.alert("accountCodes");
  }

  /** The two below never hide the error of the send: a failure here is one line with the database's code. */
  private async release(id: string): Promise<void> {
    await this.quietly("release", sql`delete from ${sql.raw(this.rules.table)} where id = ${id}`);
  }

  private async alert(
    reason: Exclude<RefusalReason, "busy"> | "accountCodes" | "down",
  ): Promise<void> {
    await this.quietly("alert", this.rules.alert(reason, this.now().toISOString()));
  }

  private async quietly(step: string, statement: SQL): Promise<void> {
    try {
      await this.db.withWorker((tx) => tx.execute(statement));
    } catch (error) {
      this.report(step, error);
    }
  }

  private report(step: string, error: unknown): void {
    this.warn(
      JSON.stringify({
        event: `${this.rules.name}_cap_error`,
        step,
        code: pgCode(error) ?? "unknown",
      }),
    );
  }
}
