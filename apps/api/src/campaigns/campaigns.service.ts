import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { jsonbRefuses } from "../http/text.ts";
import { PROVISIONAL } from "../provisional.ts";
import { isRedisLost } from "../auth/redis.ts";

// BO-18 (YB1, provisional): the SMS and e-mail campaigns. Operations or admin prepares one; management approves it, never its author; it
// can be stopped for good. This class refuses what the input alone decides (RV-22); the author, the state and the audit log are the
// definers' of migration 0172. The worker sends (`send.ts`).

export type CampaignOut = components["schemas"]["Campaign"];
export type CampaignCreateIn = components["schemas"]["CampaignCreate"];
export type CampaignPageOut = components["schemas"]["CampaignPage"];
export type CampaignAudience = components["schemas"]["CampaignAudience"];
export type CampaignReachOut = components["schemas"]["CampaignReach"];
/** A campaign as the database gives it: the state is computed here, with the clock of the app. */
export type CampaignRow = Omit<CampaignOut, "state"> & {
  status: "draft" | "approved" | "stopped";
  queued: boolean;
  cut_short: boolean;
};

/** Where a withdrawal came from: the page a message links to, or the unsubscribe button of a mailbox. */
export type OptOutSource = "message_link" | "one_click";

export interface CampaignsPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<{ items: CampaignRow[]; next_cursor: string | null } | "badCursor">;
  create(actor: Actor, at: Date, body: CampaignCreateIn): Promise<CampaignRow>;
  approve(actor: Actor, at: Date, id: string): Promise<CampaignRow>;
  stop(actor: Actor, at: Date, id: string): Promise<CampaignRow>;
  reach(
    actor: Actor,
    audience: CampaignAudience,
  ): Promise<Omit<CampaignReachOut, "emails_per_day">>;
  /** False for a token that was never sent. */
  optOut(token: string, at: Date, source: OptOutSource): Promise<boolean>;
}

/** The calendar day in Tunis, `YYYY-MM-DD`. */
const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

/** The 400s: no channel, a text the database cannot store, a day it cannot read. */
export function refusalsOf(body: CampaignCreateIn): FieldError[] {
  if (body.sms === null && body.email === null) return [{ name: "sms", reason: "required" }];
  const found: FieldError[] = [];
  const texts: [string, string[]][] = [
    ["name", [body.name]],
    ["sms", body.sms ? Object.values(body.sms) : []],
    ["email", body.email ? Object.values(body.email).flatMap((t) => [t.subject, t.body]) : []],
  ];
  for (const [name, list] of texts)
    if (list.some(jsonbRefuses)) found.push({ name, reason: "invalid" });
  // PostgreSQL has no year 0.
  if (body.starts_on < "0001-01-01") found.push({ name: "starts_on", reason: "invalid" });
  return found;
}

/** The 422s of the days (Africa/Tunis, both included). */
export function rulesOf(body: CampaignCreateIn, today: string): FieldError[] {
  if (body.ends_on < today) return [{ name: "ends_on", reason: "pastDate" }];
  return body.ends_on < body.starts_on ? [{ name: "ends_on", reason: "invalid" }] : [];
}

/** `stopped` wins, then `done`, then `ended`. */
export function stateOf(row: CampaignRow, today: string): CampaignOut["state"] {
  if (row.status === "stopped") return "stopped";
  const waiting = row.sms_counts.waiting + row.email_counts.waiting;
  if (row.status === "approved" && row.queued && waiting === 0 && !row.cut_short) return "done";
  if (today > row.ends_on) return "ended";
  if (row.status === "draft") return "draft";
  return today < row.starts_on ? "scheduled" : "sending";
}

/** The most campaign e-mails of 24 hours, all campaigns together. */
export const campaignEmailsPerDay = (dailyLimit: number): number => {
  const [part, of] = PROVISIONAL.emailCampaignShare;
  return Math.floor((dailyLimit * part) / of);
};

export class CampaignsService {
  private readonly now: () => Date;
  constructor(
    private readonly d: {
      port: CampaignsPort;
      /** `EMAIL_DAILY_LIMIT`. */
      emailDailyLimit: number;
      /** The per-IP cap of the public way out; throws when it cannot be counted. */
      optOutLimit: (ip: string) => Promise<{ allowed: boolean; retryAfterMs: number }>;
      /** The same for the button of a mailbox, with its own count. */
      oneClickLimit: (ip: string) => Promise<{ allowed: boolean; retryAfterMs: number }>;
      now?: () => Date;
    },
  ) {
    this.now = d.now ?? (() => new Date());
  }

  private out(row: CampaignRow, at: Date): CampaignOut {
    const state = stateOf(row, tunisDay(at));
    const rest: Partial<CampaignRow> & Omit<CampaignOut, "state"> = { ...row };
    delete rest.status;
    delete rest.queued;
    delete rest.cut_short;
    return { ...rest, state };
  }

  async list(actor: Actor, q: { cursor?: string; limit: number }): Promise<CampaignPageOut> {
    const at = this.now();
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return { items: page.items.map((r) => this.out(r, at)), next_cursor: page.next_cursor };
  }

  async create(actor: Actor, body: CampaignCreateIn): Promise<CampaignOut> {
    const malformed = refusalsOf(body);
    if (malformed.length > 0) throw new ApiError("VALIDATION_FAILED", malformed);
    const at = this.now();
    const refused = rulesOf(body, tunisDay(at));
    if (refused.length > 0) throw new ApiError("RULE_REFUSED", refused);
    return this.out(await this.d.port.create(actor, at, body), at);
  }

  async approve(actor: Actor, id: string): Promise<CampaignOut> {
    const at = this.now();
    return this.out(await this.d.port.approve(actor, at, id), at);
  }

  async stop(actor: Actor, id: string): Promise<CampaignOut> {
    const at = this.now();
    return this.out(await this.d.port.stop(actor, at, id), at);
  }

  async reach(actor: Actor, audience: CampaignAudience): Promise<CampaignReachOut> {
    return {
      ...(await this.d.port.reach(actor, audience)),
      emails_per_day: campaignEmailsPerDay(this.d.emailDailyLimit),
    };
  }

  /** The way out of a message, with no session: the token is the proof. Every call counts against its address. */
  async optOut(token: string, ip: string): Promise<void> {
    const limit = await this.d.optOutLimit(ip).catch((error: unknown) => {
      // T59: a lost Redis is the filter's 503, with its Retry-After.
      if (isRedisLost(error)) throw error;
      throw new ApiError("PROVIDER_UNAVAILABLE");
    });
    tooMany(limit);
    if (!(await this.d.port.optOut(token, this.now(), "message_link")))
      throw new ApiError("NOT_FOUND");
  }

  /**
   * RFC 8058: the same withdrawal, from a mail provider. An unknown token answers like a known one, and a count that cannot be made
   * does not hold the withdrawal back: nobody can retry it.
   */
  async oneClickOptOut(token: string, ip: string): Promise<void> {
    const limit = await this.d.oneClickLimit(ip).catch(() => null);
    if (limit) tooMany(limit);
    await this.d.port.optOut(token, this.now(), "one_click");
  }
}

const tooMany = (limit: { allowed: boolean; retryAfterMs: number }): void => {
  if (!limit.allowed)
    throw new ApiError("TOO_MANY_ATTEMPTS", [], Math.max(1, Math.ceil(limit.retryAfterMs / 1000)));
};
