import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  CampaignAudience,
  CampaignCreateIn,
  CampaignRow,
  CampaignsPort,
  OptOutSource,
} from "./campaigns.service.ts";
import { offerTokenHash } from "./send.ts";

type Raw = Record<string, unknown>;

const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string } };
  return e.cause?.detail ?? e.detail;
};

/** What the definers of 0172 raise, as the API's own error (the contract's table). */
export const campaignErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "preparedBySelf" }]);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && (hint === "pastDate" || hint === "invalid"))
    return new ApiError("RULE_REFUSED", [{ name: pgDetail(error) ?? "ends_on", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const text = (v: unknown): string | null => (v as string | null) ?? null;

const COLUMNS = sql`c.id, c.name, c.audience, c.sms, c.email, c.status, c.cut_short, (c.queued_at is not null) as queued,
  to_char(c.starts_on, 'YYYY-MM-DD') as starts_on, to_char(c.ends_on, 'YYYY-MM-DD') as ends_on,
  c.created_by, cb.full_name as created_by_name, c.created_at, c.approved_by, ap.full_name as approved_by_name, c.approved_at,
  c.stopped_by, st.full_name as stopped_by_name, c.stopped_at,
  to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor`;
// The names are those of the accounts today. Every role that reads a campaign reads every account (RLS of 0001).
const FROM = sql`core.campaigns c left join core.accounts cb on cb.id = c.created_by
  left join core.accounts ap on ap.id = c.approved_by left join core.accounts st on st.id = c.stopped_by`;

const NONE = { waiting: 0, sent: 0, failed: 0, skipped: 0 };

/** The rows with their counts (`core.campaign_counts`), in the same transaction. */
async function withCounts(tx: Tx, found: Raw[]): Promise<CampaignRow[]> {
  const counts =
    found.length === 0
      ? []
      : ((
          await tx.execute(
            sql`select * from core.campaign_counts(${`{${found.map((f) => f.id as string).join(",")}}`}::uuid[])`,
          )
        ).rows as Raw[]);
  return found.map((r) => {
    const own = counts.filter((n) => n.id === r.id);
    const of = (channel: "sms" | "email") => {
      const n = own.find((x) => x.channel === channel);
      return n
        ? {
            waiting: Number(n.waiting),
            sent: Number(n.sent),
            failed: Number(n.failed),
            skipped: Number(n.skipped),
          }
        : { ...NONE };
    };
    return {
      id: r.id as string,
      name: r.name as string,
      audience: r.audience as CampaignRow["audience"],
      sms: r.sms as CampaignRow["sms"],
      email: r.email as CampaignRow["email"],
      status: r.status as CampaignRow["status"],
      queued: r.queued as boolean,
      cut_short: r.cut_short as boolean,
      starts_on: r.starts_on as string,
      ends_on: r.ends_on as string,
      sms_counts: of("sms"),
      email_counts: of("email"),
      opt_outs: Number(own[0]?.opt_outs ?? 0),
      created_by: r.created_by as string,
      created_by_name: text(r.created_by_name),
      created_at: iso(r.created_at)!,
      approved_by: text(r.approved_by),
      approved_by_name: text(r.approved_by_name),
      approved_at: iso(r.approved_at),
      stopped_by: text(r.stopped_by),
      stopped_by_name: text(r.stopped_by_name),
      stopped_at: iso(r.stopped_at),
    };
  });
}

/** BO-18: reads under the actor (RLS); every step runs its definer (0172) and the read of its result in one transaction. */
export class CampaignsRepo implements CampaignsPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: { cursor?: string; limit: number }) {
    const conds: SQL[] = [sql`true`];
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor" as const;
      conds.push(sql`(c.created_at, c.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${COLUMNS} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by c.created_at desc, c.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: await withCounts(tx, page),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.created_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  create(actor: Actor, at: Date, body: CampaignCreateIn) {
    const json = (v: unknown) => (v === null ? null : JSON.stringify(v));
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.create_campaign(${body.name}, ${body.audience}, ${json(body.sms)}::jsonb, ${json(body.email)}::jsonb,
              ${body.starts_on}::date, ${body.ends_on}::date, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.approve_campaign(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  stop(actor: Actor, at: Date, id: string) {
    return this.step(actor, (tx) =>
      tx.execute(
        sql`select core.stop_campaign(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  async reach(actor: Actor, audience: CampaignAudience) {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const r = (await tx.execute(sql`select * from core.campaign_reach(${audience})`))
          .rows[0] as Raw;
        return { people: Number(r.people), sms: Number(r.sms), email: Number(r.email) };
      });
    } catch (error) {
      throw campaignErrorOf(error) ?? error;
    }
  }

  async optOut(token: string, at: Date, source: OptOutSource) {
    // no actor: the token is the proof, checked by the definer
    return this.db.withNoActor(async (tx) => {
      const r = await tx.execute(
        sql`select core.campaign_opt_out(${offerTokenHash(token)}::bytea, ${at.toISOString()}::timestamptz, ${source}) as found`,
      );
      return (r.rows[0] as { found: boolean }).found;
    });
  }

  private async step(
    actor: Actor,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<CampaignRow> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await call(tx)).rows[0] as { id: string };
        const r = await tx.execute(sql`select ${COLUMNS} from ${FROM} where c.id = ${id}::uuid`);
        return (await withCounts(tx, r.rows as Raw[]))[0]!;
      });
    } catch (error) {
      throw campaignErrorOf(error) ?? error;
    }
  }
}
