import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../../db/index.ts";
import { pgCode, pgHint } from "../../db/retry.ts";
import { TIMED_CURSOR } from "../../http/cursor.ts";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { definerErrorOf } from "../../orders/orders.repo.ts";
import type { ZoneNames } from "./quote-document.ts";
import {
  tunisDay,
  type MerchantQuoteCloseIn,
  type MerchantQuoteContractIn,
  type MerchantQuoteCreateIn,
  type MerchantQuoteOut,
  type MerchantQuotePageOut,
  type MerchantQuoteQuery,
  type MerchantQuotesPort,
} from "./quotes.service.ts";

type Raw = Record<string, unknown>;

const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string } };
  return e.cause?.detail ?? e.detail;
};

const RULE_FIELDS: Record<string, string> = {
  notQuoteRequest: "ticket_ref",
  unknownCompany: "company_id",
  otherCompany: "company_id",
};

/** What the definers of 0179 (and those of 0068 and 0083 they call) raise, as the API's own error. `dayField` is the request's own date. */
export const merchantQuoteErrorOf = (error: unknown, dayField: string): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "preparedBySelf" }]);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [{ name: "status", reason: hint ?? "stale" }]);
  if (code === "22023" && hint === "pastDate")
    return new ApiError("RULE_REFUSED", [{ name: dayField, reason: "pastDate" }]);
  if (code === "22023" && hint === "unknownZone")
    return new ApiError("RULE_REFUSED", [
      { name: `prices.${pgDetail(error) ?? 0}.zone_id`, reason: "unknownZone" },
    ]);
  if (code === "22023" && hint && RULE_FIELDS[hint])
    return new ApiError("RULE_REFUSED", [{ name: RULE_FIELDS[hint], reason: hint }]);
  if (code === "22023" && (hint === "duplicate" || hint === "invalid"))
    return new ApiError("VALIDATION_FAILED", [{ name: "prices", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const text = (v: unknown): string | null => (v as string | null) ?? null;

const columns = (
  at: Date,
) => sql`q.id, q.number, q.status, (q.status in ('draft', 'approved') and q.valid_until < ${tunisDay(at)}::date) as expired,
  q.ticket_ref, q.company_id, co.legal_name as company_name, q.shop, q.phone_e164, q.email, to_char(q.valid_until, 'YYYY-MM-DD') as valid_until,
  q.credit_limit_millimes, q.payment_terms_days, q.cod_cycle, q.cod_offsets_overdue, q.prices, q.fees,
  q.created_by, cb.full_name as created_by_name, q.created_at, q.approved_by, ap.full_name as approved_by_name, q.approved_at,
  cl.full_name as closed_by_name, q.closed_at, q.contract_id, q.price_list_id, q.contracted_at,
  to_char(q.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_cursor`;
// The names are those of the accounts today. Every role that reads a quote reads every account (RLS of 0001).
const FROM = sql`core.merchant_quotes q left join core.companies co on co.id = q.company_id
  left join core.accounts cb on cb.id = q.created_by left join core.accounts ap on ap.id = q.approved_by
  left join core.accounts cl on cl.id = q.closed_by`;

const quote = (r: Raw): MerchantQuoteOut => ({
  id: r.id as string,
  number: r.number as string,
  status: r.status as MerchantQuoteOut["status"],
  expired: r.expired as boolean,
  ticket_ref: text(r.ticket_ref),
  company_id: text(r.company_id),
  company_name: text(r.company_name),
  shop: r.shop as string,
  phone: r.phone_e164 as string,
  email: text(r.email),
  valid_until: r.valid_until as string,
  terms: {
    credit_limit_millimes: Number(r.credit_limit_millimes),
    payment_terms_days: Number(r.payment_terms_days),
    cod_cycle: r.cod_cycle as MerchantQuoteOut["terms"]["cod_cycle"],
    cod_offsets_overdue: r.cod_offsets_overdue as boolean,
  },
  prices: r.prices as MerchantQuoteOut["prices"],
  fees: r.fees as MerchantQuoteOut["fees"],
  created_by: r.created_by as string,
  created_by_name: text(r.created_by_name),
  created_at: iso(r.created_at)!,
  approved_by: text(r.approved_by),
  approved_by_name: text(r.approved_by_name),
  approved_at: iso(r.approved_at),
  closed_by_name: text(r.closed_by_name),
  closed_at: iso(r.closed_at),
  contract_id: text(r.contract_id),
  price_list_id: text(r.price_list_id),
  contracted_at: iso(r.contracted_at),
});

const read = async (tx: Tx, at: Date, id: string): Promise<MerchantQuoteOut | null> => {
  const r = await tx.execute(sql`select ${columns(at)} from ${FROM} where q.id = ${id}::uuid`);
  return r.rows[0] ? quote(r.rows[0] as Raw) : null;
};

/** GES-10: reads under the actor (RLS); every step runs its definer (0179) and the read of its result in one transaction. */
export class MerchantQuotesRepo implements MerchantQuotesPort {
  constructor(private readonly db: Db) {}

  async list(
    actor: Actor,
    at: Date,
    q: MerchantQuoteQuery,
  ): Promise<MerchantQuotePageOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length)
      conds.push(
        sql`q.status in (${sql.join(
          q.status.map((s) => sql`${s}`),
          sql`, `,
        )})`,
      );
    if (q.ticketRef) conds.push(sql`q.ticket_ref = ${q.ticketRef}`);
    if (q.cursor) {
      const m = TIMED_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(q.created_at, q.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${columns(at)} from ${FROM} where ${sql.join(conds, sql` and `)}
              order by q.created_at desc, q.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(quote),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.created_cursor as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  get(actor: Actor, at: Date, id: string) {
    return this.db.withActor(actor, (tx) => read(tx, at, id));
  }

  document(actor: Actor, at: Date, id: string) {
    return this.db.withActor(actor, async (tx) => {
      const found = await read(tx, at, id);
      if (!found) return null;
      const r = await tx.execute(
        sql`select z.id, z.name, z.name_ar, z.name_en from core.zones z
             where z.id in (select (l ->> 'zone_id')::uuid from core.merchant_quotes q, jsonb_array_elements(q.prices) l
                             where q.id = ${id}::uuid)`,
      );
      const zones: ZoneNames = new Map(
        (r.rows as Raw[]).map((z) => [
          z.id as string,
          { fr: z.name as string, ar: z.name_ar as string, en: z.name_en as string },
        ]),
      );
      return { quote: found, zones };
    });
  }

  create(actor: Actor, at: Date, body: MerchantQuoteCreateIn) {
    const t = body.terms;
    return this.step(actor, at, "valid_until", (tx) =>
      tx.execute(
        sql`select core.create_merchant_quote(${body.ticket_ref ?? null}, ${body.company_id ?? null}::uuid, ${body.shop}, ${body.phone},
              ${body.email}, ${body.valid_until}::date, ${t.credit_limit_millimes}::bigint, ${t.payment_terms_days}::integer,
              ${t.cod_cycle}, ${t.cod_offsets_overdue}::boolean, ${JSON.stringify(body.prices)}::jsonb,
              ${JSON.stringify(body.fees)}::jsonb, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  approve(actor: Actor, at: Date, id: string) {
    return this.step(actor, at, "valid_until", (tx) =>
      tx.execute(
        sql`select core.approve_merchant_quote(${id}::uuid, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  close(actor: Actor, at: Date, id: string, body: MerchantQuoteCloseIn) {
    return this.step(actor, at, "valid_until", (tx) =>
      tx.execute(
        sql`select core.close_merchant_quote(${id}::uuid, ${body.outcome}, ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  contract(actor: Actor, at: Date, id: string, body: MerchantQuoteContractIn) {
    return this.step(actor, at, "effective_on", (tx) =>
      tx.execute(
        sql`select core.contract_merchant_quote(${id}::uuid, ${body.company_id}::uuid, ${body.effective_on}::date,
              ${at.toISOString()}::timestamptz) as id`,
      ),
    );
  }

  private async step(
    actor: Actor,
    at: Date,
    dayField: string,
    call: (tx: Tx) => Promise<{ rows: unknown[] }>,
  ): Promise<MerchantQuoteOut> {
    try {
      return await this.db.withActor(actor, async (tx) => {
        const { id } = (await call(tx)).rows[0] as { id: string };
        return (await read(tx, at, id))!;
      });
    } catch (error) {
      throw merchantQuoteErrorOf(error, dayField) ?? error;
    }
  }
}
