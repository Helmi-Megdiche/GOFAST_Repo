import { sql } from "drizzle-orm";
import type { Db, DeadlockRetryOp, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import type { Balance, MePort, SavedAddress, SavedRecipient } from "./me.service.ts";

type Raw = Record<string, unknown>;
type Locale = SavedRecipient["locale"];

/**
 * An individual's rows belong to the account, a merchant's to the company (the actor's `accountId` is the company id, as in
 * orders.repo.ts). Exactly one of the two is set: the CHECK of 0001.
 */
const ownerOf = (actor: Actor) =>
  actor.role === "merchant"
    ? { account: null, company: actor.accountId }
    : { account: actor.userId, company: null };

/**
 * The caller's own rows, written in the query as well as in the RLS policy. The policy ends in `or core.staff_reads_customers()`, an arm no
 * index can serve, so on its own it makes every list scan the whole table for all tenants; an explicit equality on the owner column lets the
 * planner use the owner index and keeps the policy as the second line.
 */
const ownedBy = (alias: string, actor: Actor) => {
  const o = ownerOf(actor);
  return o.company
    ? sql`${sql.raw(alias)}.owner_company_id = ${o.company}::uuid`
    : sql`${sql.raw(alias)}.owner_account_id = ${o.account}::uuid`;
};

/**
 * A row of the address book is not the address of a recipient (it belongs to its recipient and is edited with it, Q8), not a pickup point
 * of a company (PRO-03) and not the billing address of a company: the book must never archive or rewrite those.
 */
const notARecipientsAddress = sql`not exists (select 1 from core.recipients rr where rr.address_id = a.id)
  and not a.is_pickup_point
  and not exists (select 1 from core.companies c where c.billing_address_id = a.id)`;

export type Pin = { x: number; y: number };

/** The geography value of a map pin, SQL null without one. */
export const pointOf = (pin: Pin | null | undefined) =>
  pin
    ? sql`public.ST_SetSRID(public.ST_MakePoint(${pin.x}, ${pin.y}), 4326)::public.geography`
    : sql`null`;
/** The `x` and `y` columns of an address row aliased `a`, and back to the contract's `pin`. */
export const PIN_COLUMNS = sql`public.ST_X(a.location::public.geometry) as x, public.ST_Y(a.location::public.geometry) as y`;
export const pinOut = (r: Raw): Pin | null =>
  r.x == null || r.y == null ? null : { x: Number(r.x), y: Number(r.y) };
/** The new `location` of an edited row: an omitted pin survives only the same address text (R209; `a.line` is the old one). */
export const newLocation = (pin: Pin | null | undefined, text: string) =>
  pin === undefined ? sql`case when a.line = ${text} then a.location end` : pointOf(pin);

/**
 * CMD-02: the délégation of an edited row. A value or null is stored; omitted keeps it for the same address text, else it is the one
 * of the map pin, else none (`a.line` and `a.zone_id` are the old ones).
 */
const zoneOfPin = (pin: Pin | null | undefined) =>
  pin ? sql`core.zone_at(${pin.x}, ${pin.y})` : sql`null::uuid`;
const newZone = (zoneId: string | null | undefined, pin: Pin | null | undefined, text: string) =>
  zoneId === undefined
    ? sql`coalesce(case when a.line = ${text} then a.zone_id end, ${zoneOfPin(pin)})`
    : sql`${zoneId}::uuid`;
const createdZone = (zoneId: string | null | undefined, pin: Pin | null | undefined) =>
  zoneId === undefined ? zoneOfPin(pin) : sql`${zoneId}::uuid`;
/** A chosen délégation must be an active one: 422 before anything is written. */
async function activeZoneOnly(tx: Tx, zoneId: string | null | undefined): Promise<void> {
  if (!zoneId) return;
  const r = await tx.execute(sql`select 1 from core.zones where id = ${zoneId}::uuid and active`);
  if (r.rows.length === 0)
    throw new ApiError("RULE_REFUSED", [{ name: "zone_id", reason: "outOfZone" }]);
}

const addressOut = (r: Raw): SavedAddress => ({
  id: r.id as string,
  label: (r.label as string | null) ?? "",
  text: r.line as string,
  landmark: r.landmark as string,
  pin: pinOut(r),
  zone_id: (r.zone_id as string | null) ?? null,
});
const recipientOut = (r: Raw): SavedRecipient => ({
  id: r.id as string,
  name: r.name as string,
  phone: r.phone as string,
  address: r.address as string,
  landmark: r.landmark as string,
  locale: r.locale as Locale,
  pin: pinOut(r),
  zone_id: (r.zone_id as string | null) ?? null,
});

const RECIPIENT_COLUMNS = sql`r.id, r.name, r.phone_e164 as phone, a.line as address, a.landmark, r.locale, a.zone_id, ${PIN_COLUMNS}`;

/** The two list statements, exported so that the plan test explains exactly what the routes run. */
export const listAddressesQuery = (
  actor: Actor,
) => sql`select a.id, a.label, a.line, a.landmark, a.zone_id, ${PIN_COLUMNS} from core.addresses a
  where ${ownedBy("a", actor)} and a.archived_at is null and ${notARecipientsAddress}
  order by a.created_at, a.id`;
export const listRecipientsQuery = (
  actor: Actor,
) => sql`select ${RECIPIENT_COLUMNS} from core.recipients r join core.addresses a on a.id = r.address_id
  where ${ownedBy("r", actor)} and r.archived_at is null order by r.created_at, r.id`;

/** Thrown inside a transaction to roll it back, and caught outside it. */
class NothingToKeep extends Error {}

/**
 * The reads and writes of GH-122. Every call runs under the actor, so the RLS decides whose rows are visible and the grants of 0014
 * what may change. The `archived_at is null` filters keep an order's rows (all archived, orders.repo.ts) and deleted rows out.
 * RV-23: `line`, `name` and `phone_e164` are NOT NULL today. When the erasure of R105 (PLAN-PR-9-4a2) makes them nullable, the lists
 * and the updates here must skip an erased row in the same change.
 * For 9-4a2 (R105): fastgo_app cannot update an archived row (0014: the update policies read only unarchived rows), so the erasure of a saved
 * row needs its own login or its own policy; it cannot go through these queries.
 */
export class MeRepo implements MePort {
  constructor(private readonly db: Db) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>, retry?: DeadlockRetryOp): Promise<T> {
    return this.db.withActor(actor, fn, retry);
  }

  /**
   * B1 (GH-23): every write of the saved rows reads the status of the account FOR SHARE as the first statement of its own transaction. A close
   * that commits first is seen as closed (nothing is written); a close that comes later waits for this transaction (the account row is always
   * locked first, see close_account in 0016). The check of the service before it is only the early answer.
   */
  private runWrite<T>(
    actor: Actor,
    fn: (tx: Tx) => Promise<T>,
    retry?: DeadlockRetryOp,
  ): Promise<T> {
    return this.run(
      actor,
      async (tx) => {
        const r = (
          await tx.execute(
            sql`select status from core.accounts where id = ${actor.userId}::uuid for share`,
          )
        ).rows[0] as Raw | undefined;
        if (!r || r.status !== "active") throw new ApiError("ACCESS_DENIED");
        return fn(tx);
      },
      retry,
    );
  }

  /** #139: a write of `DEADLOCK_RETRY` (db/retry.ts): a deadlock re-runs the whole transaction once. */
  private runWriteRetry<T>(
    op: DeadlockRetryOp,
    actor: Actor,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.runWrite(actor, fn, op);
  }

  private runRetry<T>(op: DeadlockRetryOp, actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.run(actor, fn, op);
  }

  /** R605 ESP-03 (GH-182): what the caller owes (their own rows only, RLS). One statement, so both figures share a snapshot. */
  async balance(actor: Actor): Promise<Balance> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.return_balance(${actor.userId}::uuid) as returns, core.amount_due(${actor.userId}::uuid) as due`,
      );
      const row = r.rows[0] as Raw;
      return { returnBalanceMillimes: Number(row.returns), amountDueMillimes: Number(row.due) };
    });
  }

  /** R105: closes the caller's account. The definer decides and returns the outcome; only a close leaves an audit event (no name, no phone). */
  closeAccount(
    actor: Actor,
    prove: () => Promise<void>,
  ): Promise<"closed" | "alreadyClosed" | "activeOrder" | "amountDue" | "openClaim" | "lastAdmin"> {
    return this.runRetry("closeMe", actor, async (tx) => {
      const outcome = (
        (await tx.execute(sql`select core.close_account() as outcome`)).rows[0] as Raw
      ).outcome as
        "closed" | "alreadyClosed" | "activeOrder" | "amountDue" | "openClaim" | "lastAdmin";
      if (outcome === "closed") {
        // SEC4: the last check, before the commit. It throws, and the transaction is rolled back.
        await prove();
        await tx.execute(
          sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
              values (${actor.userId}::uuid, ${actor.role}, 'account.closed', 'account', ${actor.userId}, '{}'::jsonb)`,
        );
      }
      return outcome;
    });
  }

  readAccount(actor: Actor): Promise<{ status: string } | null> {
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(sql`select status from core.accounts where id = ${actor.userId}::uuid`)
      ).rows[0] as Raw | undefined;
      return r ? { status: r.status as string } : null;
    });
  }

  // ---- addresses --------------------------------------------------------------------------------------------------------------

  listAddresses(actor: Actor): Promise<SavedAddress[]> {
    return this.run(actor, async (tx) =>
      (await tx.execute(listAddressesQuery(actor))).rows.map((r) => addressOut(r as Raw)),
    );
  }

  createAddress(
    actor: Actor,
    v: {
      label: string;
      text: string;
      landmark: string;
      pin?: Pin | null;
      zoneId?: string | null;
    },
    at: Date,
  ): Promise<SavedAddress> {
    const owner = ownerOf(actor);
    return this.runWrite(actor, async (tx) => {
      await activeZoneOnly(tx, v.zoneId);
      const r = await tx.execute(
        sql`insert into core.addresses as a (owner_account_id, owner_company_id, label, line, landmark, location, zone_id, created_at)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${v.label}, ${v.text}, ${v.landmark}, ${pointOf(v.pin)},
                      ${createdZone(v.zoneId, v.pin)}, ${at.toISOString()}::timestamptz)
              returning a.id, a.label, a.line, a.landmark, a.zone_id, ${PIN_COLUMNS}`,
      );
      return addressOut(r.rows[0] as Raw);
    });
  }

  updateAddress(
    actor: Actor,
    id: string,
    v: {
      label: string;
      text: string;
      landmark: string;
      pin?: Pin | null;
      zoneId?: string | null;
    },
  ): Promise<SavedAddress | null> {
    return this.runWrite(actor, async (tx) => {
      await activeZoneOnly(tx, v.zoneId);
      const r = (
        await tx.execute(
          sql`update core.addresses a set label = ${v.label}, line = ${v.text}, landmark = ${v.landmark},
                     location = ${newLocation(v.pin, v.text)}, zone_id = ${newZone(v.zoneId, v.pin, v.text)}
              where a.id = ${id}::uuid and a.archived_at is null and ${notARecipientsAddress}
              returning a.id, a.label, a.line, a.landmark, a.zone_id, ${PIN_COLUMNS}`,
        )
      ).rows[0] as Raw | undefined;
      return r ? addressOut(r) : null;
    });
  }

  archiveAddress(actor: Actor, id: string, at: Date): Promise<boolean> {
    return this.runWriteRetry("deleteAddress", actor, async (tx) => {
      const done = await tx.execute(
        sql`update core.addresses a set archived_at = ${at.toISOString()}::timestamptz
            where a.id = ${id}::uuid and a.archived_at is null and ${notARecipientsAddress}
            returning a.id`,
      );
      if (done.rows.length > 0) return true;
      // Nothing to archive: either the row is not the caller's (the RLS hides it: 404) or it is already archived (204, Q1).
      const own = await tx.execute(
        sql`select 1 from core.addresses a where a.id = ${id}::uuid and ${notARecipientsAddress}`,
      );
      return own.rows.length > 0;
    });
  }

  // ---- recipients -------------------------------------------------------------------------------------------------------------

  listRecipients(actor: Actor): Promise<SavedRecipient[]> {
    return this.run(actor, async (tx) =>
      (await tx.execute(listRecipientsQuery(actor))).rows.map((r) => recipientOut(r as Raw)),
    );
  }

  createRecipient(
    actor: Actor,
    v: {
      name: string;
      phone: string;
      address: string;
      landmark: string;
      locale: Locale;
      pin?: Pin | null;
      zoneId?: string | null;
    },
    at: Date,
  ): Promise<SavedRecipient> {
    const owner = ownerOf(actor);
    const when = sql`${at.toISOString()}::timestamptz`;
    return this.runWrite(actor, async (tx) => {
      await activeZoneOnly(tx, v.zoneId);
      // The recipient has its OWN address row (never null, Q8): text, landmark and pin, like the address book (R201).
      const address = (
        await tx.execute(
          sql`insert into core.addresses (owner_account_id, owner_company_id, line, landmark, location, zone_id, created_at)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${v.address}, ${v.landmark}, ${pointOf(v.pin)},
                      ${createdZone(v.zoneId, v.pin)}, ${when})
              returning id`,
        )
      ).rows[0] as Raw;
      const id = (
        (
          await tx.execute(
            sql`insert into core.recipients (owner_account_id, owner_company_id, name, phone_e164, address_id, locale, created_at)
                values (${owner.account}::uuid, ${owner.company}::uuid, ${v.name}, ${v.phone}, ${address.id as string}::uuid, ${v.locale}, ${when})
                returning id`,
          )
        ).rows[0] as Raw
      ).id as string;
      return this.read(tx, id) as Promise<SavedRecipient>;
    });
  }

  private async read(tx: Tx, id: string): Promise<SavedRecipient | null> {
    const r = (
      await tx.execute(
        sql`select ${RECIPIENT_COLUMNS} from core.recipients r join core.addresses a on a.id = r.address_id where r.id = ${id}::uuid`,
      )
    ).rows[0] as Raw | undefined;
    return r ? recipientOut(r) : null;
  }

  updateRecipient(
    actor: Actor,
    id: string,
    v: {
      name: string;
      phone: string;
      address: string;
      landmark: string;
      locale: Locale | null;
      pin?: Pin | null;
      zoneId?: string | null;
    },
  ): Promise<SavedRecipient | null> {
    // A saved recipient always has its own address row. One that has none (a row of the old shape) is not editable: throwing inside the
    // transaction rolls back the name and phone written just before, so the 404 leaves nothing behind.
    return this.runWrite(actor, async (tx) => {
      await activeZoneOnly(tx, v.zoneId);
      const r = (
        await tx.execute(
          sql`update core.recipients r set name = ${v.name}, phone_e164 = ${v.phone}, locale = coalesce(${v.locale}::text, r.locale)
              where r.id = ${id}::uuid and r.archived_at is null
              returning r.address_id`,
        )
      ).rows[0] as Raw | undefined;
      if (!r) return null;
      if (r.address_id == null) throw new NothingToKeep();
      await tx.execute(
        sql`update core.addresses a set line = ${v.address}, landmark = ${v.landmark},
                   location = ${newLocation(v.pin, v.address)}, zone_id = ${newZone(v.zoneId, v.pin, v.address)}
            where a.id = ${r.address_id as string}::uuid and a.archived_at is null`,
      );
      return this.read(tx, id);
    }).catch((error: unknown) => {
      if (error instanceof NothingToKeep) return null;
      throw error;
    });
  }

  archiveRecipient(actor: Actor, id: string, at: Date): Promise<boolean> {
    const when = sql`${at.toISOString()}::timestamptz`;
    return this.runWriteRetry("deleteRecipient", actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`update core.recipients r set archived_at = ${when} where r.id = ${id}::uuid and r.archived_at is null returning r.address_id`,
        )
      ).rows[0] as Raw | undefined;
      if (r) {
        // The recipient and its own address row go together.
        await tx.execute(
          sql`update core.addresses set archived_at = ${when} where id = ${r.address_id as string}::uuid and archived_at is null`,
        );
        return true;
      }
      return (
        (await tx.execute(sql`select 1 from core.recipients where id = ${id}::uuid`)).rows.length >
        0
      );
    });
  }
}
