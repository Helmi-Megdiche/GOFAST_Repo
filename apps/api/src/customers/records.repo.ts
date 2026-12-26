import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { setCompanyIdentity } from "../merchants/company-identity.ts";
import { nameCursorOf } from "../merchants/name-cursor.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { PROVISIONAL } from "../provisional.ts";
import type {
  CustomerRecordNew,
  CustomerRecordOut,
  CustomerRecordPageOut,
  CustomerRecordUpdateIn,
  RecordListQuery,
  RecordsPort,
} from "./records.service.ts";

type Raw = Record<string, unknown>;
type Finance = NonNullable<CustomerRecordOut["finance"]>;

/** The `detail` of a database error, on the error or on the driver error under Drizzle's. */
const pgDetail = (error: unknown): string | undefined => {
  const e = error as { detail?: string; cause?: { detail?: string; constraint?: string } };
  return e.cause?.detail ?? e.detail;
};

/** What the definers of 0095 raise, as the API's own error (the contract's table). */
export const recordErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  if (code === "55000")
    return new ApiError("STATE_CONFLICT", [
      { name: pgDetail(error) ?? "id", reason: pgHint(error) ?? "stale" },
    ]);
  const field = pgDetail(error);
  if (code === "22023" && field)
    return new ApiError("VALIDATION_FAILED", [{ name: field, reason: "invalid" }]);
  if (code === "23505") {
    const constraint = (error as { cause?: { constraint?: string } }).cause?.constraint;
    if (constraint === "accounts_phone_e164_key")
      return new ApiError("RULE_REFUSED", [{ name: "phone", reason: "phoneTaken" }]);
    if (constraint === "accounts_email_key")
      return new ApiError("RULE_REFUSED", [{ name: "email", reason: "emailTaken" }]);
  }
  return definerErrorOf(error);
};

/** QH2: what holds back a close, as the fields of the 409 (those of closeMe). */
const HELD_BY: Record<string, { name: string; reason: string }> = {
  activeOrder: { name: "orders", reason: "activeOrder" },
  amountDue: { name: "amount_due", reason: "amountDue" },
  openClaim: { name: "claims", reason: "openClaim" },
};

const money = (v: unknown): number | null => (v == null ? null : Number(v));

const finance = (r: Raw): Finance | null =>
  r.credit_state == null
    ? null
    : {
        has_contract: r.has_contract as boolean,
        contract_to_approve: r.contract_to_approve as boolean,
        outstanding_millimes: money(r.outstanding_millimes),
        credit_limit_millimes: money(r.credit_limit_millimes),
        credit_state: r.credit_state as Finance["credit_state"],
      };

const summary = (r: Raw) => ({
  id: r.id as string,
  kind: r.kind as CustomerRecordOut["kind"],
  name: r.name as string | null,
  status: r.status as CustomerRecordOut["status"],
  orders_30d: r.orders_30d as number,
  returned_30d: r.returned_30d as number,
  finance: finance(r),
});

const suspension = (r: Raw): CustomerRecordOut["suspension"] =>
  r.suspended_at == null
    ? null
    : {
        reason: r.suspension_reason as string,
        suspended_at: new Date(r.suspended_at as string).toISOString(),
      };

/** `core.customer_records`, every argument in its place, and the suspension of each row; its order (name, then id) is kept. */
const records = async (
  tx: Tx,
  q: Partial<RecordListQuery> & { id?: string; limit: number; at: Date },
): Promise<Raw[]> =>
  (
    await tx.execute(
      sql`select r.*, s.suspended_at, s.reason as suspension_reason from core.customer_records(${q.id ?? null}::uuid, ${q.view ?? null}, ${q.search?.name ?? null},
            ${q.search?.taxNumber ?? null}, ${q.search?.phone ?? null}, ${q.after?.[0] ?? null}, ${q.after?.[1] ?? null}::uuid,
            ${q.limit}::integer, ${q.at.toISOString()}::timestamptz, ${PROVISIONAL.customerNearLimitPercent}::integer) r
            left join lateral core.customer_suspension(r.id) s on true
           order by coalesce(r.name, ''), r.id`,
    )
  ).rows as Raw[];

/** QH2: the people removed from the company whose account still holds their identity, last removed first. */
async function formerMembers(
  tx: Tx,
  companyId: string,
): Promise<NonNullable<CustomerRecordOut["former_members"]>> {
  const found = await tx.execute(
    sql`select a.id as account_id, a.full_name as name, a.phone_e164 as phone, a.email, m.removed_at
          from core.company_members m join core.accounts a on a.id = m.account_id
         where m.company_id = ${companyId}::uuid and m.removed_at is not null and a.status = 'active'
           and not exists (select 1 from core.company_members o where o.account_id = a.id and o.removed_at is null)
         order by m.removed_at desc, a.id`,
  );
  return (found.rows as Raw[]).map((r) => ({
    ...(r as NonNullable<CustomerRecordOut["former_members"]>[number]),
    removed_at: new Date(r.removed_at as string).toISOString(),
  }));
}

/** The choice of one account (`a`) and the latest dated row of it (`o`): the columns of `offerOf`. */
const OFFER_COLUMNS = sql`a.notify_offers and a.status = 'active' as offers_agreed, o.agreed as offers_row,
  o.source as offers_source, o.at as offers_at`;
const OFFER_JOIN = sql`left join lateral (select c.agreed, c.source, c.at from core.offer_consents c
  where c.account_id = a.id order by c.id desc limit 1) o on true`;

type Offer = NonNullable<CustomerRecordOut["offers"]>;
/** A row that disagrees with the present value dates nothing. */
const offerOf = (r: Raw): Offer => {
  const agreed = r.offers_agreed as boolean;
  const dated = r.offers_row === agreed;
  return {
    agreed,
    changed_at: dated ? new Date(r.offers_at as string).toISOString() : null,
    source: dated ? (r.offers_source as Offer["source"]) : null,
  };
};

/** One record with its person, its people and its addresses; the lists are read under the actor (RLS). */
async function read(tx: Tx, actor: Actor, id: string, at: Date): Promise<CustomerRecordOut | null> {
  const found = (await records(tx, { id, limit: 1, at }))[0];
  if (!found) return null;
  const merchant = found.kind === "merchant";
  const person = (await tx.execute(sql`select * from core.customer_person(${id}::uuid)`))
    .rows[0] as Raw | undefined;
  const contacts = merchant
    ? (
        (
          await tx.execute(
            sql`select a.id as account_id, a.full_name as name, a.phone_e164 as phone, a.email, m.role, ${OFFER_COLUMNS}
                  from core.company_members m join core.accounts a on a.id = m.account_id ${OFFER_JOIN}
                 where m.company_id = ${id}::uuid and m.removed_at is null and a.status = 'active'
                 order by m.created_at, m.account_id`,
          )
        ).rows as Raw[]
      ).map(
        (r) =>
          ({
            account_id: r.account_id,
            name: r.name,
            phone: r.phone,
            email: r.email,
            role: r.role,
            offers: offerOf(r),
          }) as CustomerRecordOut["contacts"][number],
      )
    : [];
  // the record of a private customer is their account
  const offers = merchant
    ? null
    : offerOf(
        (
          await tx.execute(
            sql`select ${OFFER_COLUMNS} from core.accounts a ${OFFER_JOIN} where a.id = ${id}::uuid`,
          )
        ).rows[0] as Raw,
      );
  const owner = merchant ? sql`a.owner_company_id` : sql`a.owner_account_id`;
  // The rule of GET /v1/me/addresses (me.repo.ts), but the pickup points, which the contract lists.
  const addresses = (
    await tx.execute(
      sql`select a.id, coalesce(a.label, '') as label, a.line as text, a.landmark, a.is_pickup_point from core.addresses a
           where ${owner} = ${id}::uuid and a.archived_at is null
             and not exists (select 1 from core.recipients rr where rr.address_id = a.id)
             and not exists (select 1 from core.companies c where c.billing_address_id = a.id)
           order by coalesce(a.label, ''), a.id`,
    )
  ).rows as CustomerRecordOut["addresses"];
  return {
    ...summary(found),
    suspension: suspension(found),
    created_at: new Date(found.created_at as string).toISOString(),
    tax_number: found.tax_number as string | null,
    billing_address: merchant ? await billingAddress(tx, id) : null,
    revenue_30d_millimes: money(found.revenue_30d_millimes),
    phone: (person?.phone as string | null) ?? null,
    phone_verified: (person?.phone_verified as boolean) ?? false,
    email: (person?.email as string | null) ?? null,
    // Nobody to correct (a closed record, a company with no active admin): locked.
    contact_locked: found.status !== "active" || !person || (person.contact_locked as boolean),
    email_locked: found.status !== "active" || !person || (person.email_locked as boolean),
    contacts,
    offers,
    former_members: actor.role !== "admin" ? null : merchant ? await formerMembers(tx, id) : [],
    addresses,
  };
}

const billingAddress = async (tx: Tx, company: string): Promise<string | null> =>
  ((
    await tx.execute(
      sql`select a.line from core.companies c join core.addresses a on a.id = c.billing_address_id where c.id = ${company}::uuid`,
    )
  ).rows[0]?.line as string | undefined) ?? null;

export class RecordsRepo implements RecordsPort {
  constructor(private readonly db: Db) {}

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw recordErrorOf(error) ?? error;
    }
  }

  list(actor: Actor, q: RecordListQuery): Promise<CustomerRecordPageOut> {
    return this.run(actor, async (tx) => {
      const found = await records(tx, { ...q, limit: q.limit + 1 });
      const items = found
        .slice(0, q.limit)
        .map((r) => ({ ...summary(r), suspended: r.suspended_at != null }));
      const last = items[items.length - 1];
      // The counts are on the first page only; no row for a role that reads no money.
      const counts = q.after
        ? undefined
        : (
            await tx.execute(
              sql`select overdue, to_approve from core.customer_record_counts(${q.at.toISOString()}::timestamptz)`,
            )
          ).rows[0];
      return {
        items,
        counts: (counts as CustomerRecordPageOut["counts"] | undefined) ?? null,
        next_cursor: found.length > q.limit && last ? nameCursorOf(last.name ?? "", last.id) : null,
      };
    });
  }

  get(actor: Actor, id: string, at: Date): Promise<CustomerRecordOut | null> {
    return this.run(actor, (tx) => read(tx, actor, id, at));
  }

  create(actor: Actor, body: CustomerRecordNew, at: Date): Promise<CustomerRecordOut> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.create_customer(${body.kind}, ${body.name}, ${body.contact_name}, ${body.phone}, ${body.email},
              ${body.tax_number}, ${body.locale}, ${at.toISOString()}::timestamptz) as id`,
      );
      const id = (r.rows[0] as { id: string }).id;
      if (body.billing_address !== null)
        await setCompanyIdentity(tx, id, { billing_address: body.billing_address }, at);
      return (await read(tx, actor, id, at))!;
    });
  }

  setSuspension(
    actor: Actor,
    id: string,
    suspended: boolean,
    reason: string,
    at: Date,
  ): Promise<CustomerRecordOut> {
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.set_customer_suspension(${id}::uuid, ${suspended}::boolean, ${reason}, ${at.toISOString()}::timestamptz)`,
      );
      return (await read(tx, actor, id, at))!;
    });
  }

  closeFormerMember(
    actor: Actor,
    id: string,
    accountId: string,
    at: Date,
  ): Promise<CustomerRecordOut> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.close_former_member(${id}::uuid, ${accountId}::uuid) as outcome`,
      );
      const held = HELD_BY[(r.rows[0] as { outcome: string }).outcome];
      if (held) throw new ApiError("STATE_CONFLICT", [held]);
      return (await read(tx, actor, id, at))!;
    });
  }

  update(
    actor: Actor,
    id: string,
    { billing_address, ...body }: CustomerRecordUpdateIn,
    at: Date,
  ): Promise<CustomerRecordOut> {
    return this.run(actor, async (tx) => {
      // one transaction: a refused field leaves the others as they were
      if (Object.keys(body).length > 0)
        await tx.execute(
          sql`select core.update_customer(${id}::uuid,
              ${body.name !== undefined}::boolean, ${body.name ?? null},
              ${body.contact_name !== undefined}::boolean, ${body.contact_name ?? null},
              ${body.tax_number !== undefined}::boolean, ${body.tax_number ?? null},
              ${body.phone !== undefined}::boolean, ${body.phone ?? null},
              ${body.email !== undefined}::boolean, ${body.email ?? null},
              ${at.toISOString()}::timestamptz)`,
        );
      if (billing_address !== undefined) await setCompanyIdentity(tx, id, { billing_address }, at);
      return (await read(tx, actor, id, at))!;
    });
  }
}
