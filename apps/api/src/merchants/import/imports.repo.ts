import { sql } from "drizzle-orm";
import type { Db } from "../../db/index.ts";
import type { Actor } from "../../http/session.ts";
import { definerErrorOf } from "../../orders/orders.repo.ts";
import { announcedFeesOf } from "../../pricing/pricing.repo.ts";
import { creditFacts } from "../credit.repo.ts";
import { pickupPin } from "../pickup-pin.ts";
import type { ImportLineOut, ImportOut, ImportsPort, Sender } from "./imports.service.ts";

type Raw = Record<string, unknown>;

/** The reads and the one write of the order import. Every call runs under the actor: the RLS and the definer decide. */
export class OrderImportsRepo implements ImportsPort {
  constructor(private readonly db: Db) {}

  /** The stored account and company of a merchant session (RV-19): who sends every order of the file. */
  async sender(actor: Actor): Promise<Sender | null> {
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(
        sql`select a.status, a.phone_e164, a.phone_verified_at, c.legal_name, c.suspended_at
              from core.accounts a, core.companies c
             where a.id = ${actor.userId}::uuid and c.id = ${actor.accountId}::uuid`,
      ),
    );
    const row = (r.rows as Raw[])[0];
    if (!row) return null;
    return {
      active: row.status === "active",
      suspended: row.suspended_at != null,
      phone: row.phone_verified_at == null ? null : ((row.phone_e164 as string | null) ?? null),
      companyName: row.legal_name as string,
    };
  }

  pickupPin(actor: Actor, from: Parameters<typeof pickupPin>[2]) {
    return pickupPin(this.db, actor, from);
  }

  credit(actor: Actor, at: Date) {
    return this.db.withActor(actor, (tx) => creditFacts(tx, actor.accountId, at));
  }

  /** Read under the merchant: the RLS gives its own orders only. An order that staff moved to another pickup slot since is not asked. */
  async surchargesOfOrders(actor: Actor, orderIds: string[], pickupStart: string) {
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(sql`select surcharges from core.orders
         where id in (${sql.join(
           orderIds.map((id) => sql`${id}::uuid`),
           sql`, `,
         )}) and pickup_slot_start = ${pickupStart}::timestamptz order by created_at, id limit 1`),
    );
    const row = r.rows[0] as Raw | undefined;
    return (row?.surcharges as ImportOut["surcharges"]) ?? null;
  }

  /** PRO-02: read under the merchant (the RLS gives its company's orders), the recent orders once for the whole file. */
  async alreadyOrdered(
    actor: Actor,
    recipients: Parameters<ImportsPort["alreadyOrdered"]>[1],
    since: Date,
    except: string[],
  ): Promise<(string | null)[]> {
    if (recipients.length === 0) return [];
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(sql`
        with recent as materialized (
          select o.id, o.tracking_number, o.created_at, rc.phone_e164 as phone, a.line as address,
                 (select coalesce(sum(p.cod_millimes), 0) from core.parcels p where p.order_id = o.id) as cod
            from core.orders o
            join core.recipients rc on rc.id = o.recipient_id
            join core.addresses a on a.id = rc.address_id
           where o.owner_company_id = ${actor.accountId}::uuid and o.status <> 'canceled'
             and o.created_at > ${since.toISOString()}::timestamptz
             and not (o.id = any(${`{${except.join(",")}}`}::uuid[]))
        ), latest as (
          select distinct on (phone, address, cod) phone, address, cod, tracking_number
            from recent order by phone, address, cod, created_at desc, id desc
        )
        select r.tracking_number as tracking
          from jsonb_to_recordset(${JSON.stringify(
            recipients.map((x, n) => ({
              n,
              phone: x.phone,
              address: x.address,
              cod: x.codMillimes,
            })),
          )}::jsonb) as l(n integer, phone text, address text, cod bigint)
          left join latest r on r.phone = l.phone and r.address = l.address and r.cod = l.cod
         order by l.n`),
    );
    return (r.rows as Raw[]).map((x) => (x.tracking as string | null) ?? null);
  }

  /** Read under the merchant, as `surchargesOfOrders`; a fee is the order's own whatever its pickup slot became. */
  async feesOfOrders(actor: Actor, orderIds: string[]) {
    const r = await this.db.withActor(actor, (tx) =>
      tx.execute(sql`select retry_fee_millimes, return_fee_millimes, travel_fee_millimes from core.orders
         where id in (${sql.join(
           orderIds.map((id) => sql`${id}::uuid`),
           sql`, `,
         )}) order by created_at, id limit 1`),
    );
    const row = r.rows[0] as Raw | undefined;
    return row ? announcedFeesOf(row) : null;
  }

  async record(actor: Actor, report: Parameters<ImportsPort["record"]>[1]): Promise<void> {
    try {
      await this.db.withActor(actor, (tx) =>
        tx.execute(
          sql`select core.record_order_import(${report.id}::uuid, ${report.fileName}, ${report.dryRun},
                ${report.at.toISOString()}::timestamptz, ${JSON.stringify(report.lines)}::jsonb,
                ${JSON.stringify(report.surcharges)}::jsonb, ${JSON.stringify(report.fees)}::jsonb)`,
        ),
      );
    } catch (error) {
      throw definerErrorOf(error) ?? error;
    }
  }

  async read(actor: Actor, id: string): Promise<ImportOut | null> {
    return this.db.withActor(actor, async (tx) => {
      const head = (await tx.execute(sql`select * from core.order_imports where id = ${id}::uuid`))
        .rows[0] as Raw | undefined;
      if (!head) return null;
      const lines = await tx.execute(
        sql`select * from core.order_import_lines where import_id = ${id}::uuid order by line`,
      );
      return {
        id: head.id as string,
        file_name: head.file_name as string,
        dry_run: head.dry_run as boolean,
        created_at: new Date(head.created_at as string).toISOString(),
        line_count: Number(head.line_count),
        valid_count: Number(head.valid_count),
        refused_count: Number(head.refused_count),
        total_millimes: Number(head.total_millimes),
        surcharges: head.surcharges as ImportOut["surcharges"],
        // null: a report written before 0116.
        announced_fees: head.retry_fee_millimes == null ? null : announcedFeesOf(head),
        lines: (lines.rows as Raw[]).map((l) => ({
          line: Number(l.line),
          status: l.status as ImportLineOut["status"],
          recipient_name: (l.recipient_name as string | null) ?? null,
          city: (l.city as string | null) ?? null,
          price_millimes: l.price_millimes == null ? null : Number(l.price_millimes),
          order_id: (l.order_id as string | null) ?? null,
          tracking_number: (l.tracking_number as string | null) ?? null,
          errors: l.errors as ImportLineOut["errors"],
          already_ordered: (l.already_ordered as string | null) ?? null,
        })),
      };
    });
  }
}
