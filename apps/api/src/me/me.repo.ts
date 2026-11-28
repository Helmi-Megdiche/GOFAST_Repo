import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { MePort, SavedAddress, SavedRecipient } from "./me.service.ts";

type Raw = Record<string, unknown>;
type Locale = SavedRecipient["locale"];

/**
 * An individual's rows belong to the account, a merchant's to the company (the actor's `accountId` is the company id, as in
 * orders.repo.ts). Exactly one of the two is set: the CHECK of 0001.
 */
const ownerOf = (actor: Actor) =>
  actor.role === "merchant" ? { account: null, company: actor.accountId } : { account: actor.userId, company: null };

/** A row of the address book is not the address of a recipient: that one belongs to its recipient and is edited with it (Q8). */
const notARecipientsAddress = sql`not exists (select 1 from core.recipients rr where rr.address_id = a.id)`;

const addressOut = (r: Raw): SavedAddress => ({
  id: r.id as string,
  label: (r.label as string | null) ?? "",
  text: r.line as string,
  landmark: r.landmark as string,
});
const recipientOut = (r: Raw): SavedRecipient => ({
  id: r.id as string,
  name: r.name as string,
  phone: r.phone as string,
  address: r.address as string,
  landmark: r.landmark as string,
  locale: r.locale as Locale,
});

const RECIPIENT_COLUMNS = sql`r.id, r.name, r.phone_e164 as phone, a.line as address, a.landmark, r.locale`;

/**
 * The reads and writes of GH-122. Every call runs under the actor, so the RLS decides whose rows are visible and the grants of 0014
 * what may change. The `archived_at is null` filters keep an order's rows (all archived, orders.repo.ts) and deleted rows out.
 * RV-23: `line`, `name` and `phone_e164` are NOT NULL today. When the erasure of R105 (PLAN-PR-9-4a2) makes them nullable, the lists
 * and the updates here must skip an erased row in the same change.
 */
export class MeRepo implements MePort {
  constructor(private readonly db: Db) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withActor(actor, fn);
  }

  readAccount(actor: Actor): Promise<{ status: string } | null> {
    return this.run(actor, async (tx) => {
      const r = (await tx.execute(sql`select status from core.accounts where id = ${actor.userId}::uuid`)).rows[0] as Raw | undefined;
      return r ? { status: r.status as string } : null;
    });
  }

  // ---- addresses --------------------------------------------------------------------------------------------------------------

  listAddresses(actor: Actor): Promise<SavedAddress[]> {
    return this.run(actor, async (tx) =>
      (
        await tx.execute(
          sql`select a.id, a.label, a.line, a.landmark from core.addresses a
              where a.archived_at is null and ${notARecipientsAddress}
              order by a.created_at, a.id`,
        )
      ).rows.map((r) => addressOut(r as Raw)),
    );
  }

  createAddress(actor: Actor, v: { label: string; text: string; landmark: string }, at: Date): Promise<SavedAddress> {
    const owner = ownerOf(actor);
    return this.run(actor, async (tx) =>
      addressOut(
        (
          await tx.execute(
            sql`insert into core.addresses (owner_account_id, owner_company_id, label, line, landmark, created_at)
                values (${owner.account}::uuid, ${owner.company}::uuid, ${v.label}, ${v.text}, ${v.landmark}, ${at.toISOString()}::timestamptz)
                returning id, label, line, landmark`,
          )
        ).rows[0] as Raw,
      ),
    );
  }

  updateAddress(actor: Actor, id: string, v: { label: string; text: string; landmark: string }): Promise<SavedAddress | null> {
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`update core.addresses a set label = ${v.label}, line = ${v.text}, landmark = ${v.landmark}
              where a.id = ${id}::uuid and a.archived_at is null and ${notARecipientsAddress}
              returning a.id, a.label, a.line, a.landmark`,
        )
      ).rows[0] as Raw | undefined;
      return r ? addressOut(r) : null;
    });
  }

  archiveAddress(actor: Actor, id: string, at: Date): Promise<boolean> {
    return this.run(actor, async (tx) => {
      const done = await tx.execute(
        sql`update core.addresses a set archived_at = ${at.toISOString()}::timestamptz
            where a.id = ${id}::uuid and a.archived_at is null and ${notARecipientsAddress}
            returning a.id`,
      );
      if (done.rows.length > 0) return true;
      // Nothing to archive: either the row is not the caller's (the RLS hides it: 404) or it is already archived (204, Q1).
      const own = await tx.execute(sql`select 1 from core.addresses a where a.id = ${id}::uuid and ${notARecipientsAddress}`);
      return own.rows.length > 0;
    });
  }

  // ---- recipients -------------------------------------------------------------------------------------------------------------

  listRecipients(actor: Actor): Promise<SavedRecipient[]> {
    return this.run(actor, async (tx) =>
      (
        await tx.execute(
          sql`select ${RECIPIENT_COLUMNS} from core.recipients r join core.addresses a on a.id = r.address_id
              where r.archived_at is null order by r.created_at, r.id`,
        )
      ).rows.map((r) => recipientOut(r as Raw)),
    );
  }

  createRecipient(
    actor: Actor,
    v: { name: string; phone: string; address: string; landmark: string; locale: Locale },
    at: Date,
  ): Promise<SavedRecipient> {
    const owner = ownerOf(actor);
    const when = sql`${at.toISOString()}::timestamptz`;
    return this.run(actor, async (tx) => {
      // The recipient has its OWN address row (never null, Q8): text and landmark only, like the address book (R201).
      const address = (
        await tx.execute(
          sql`insert into core.addresses (owner_account_id, owner_company_id, line, landmark, created_at)
              values (${owner.account}::uuid, ${owner.company}::uuid, ${v.address}, ${v.landmark}, ${when}) returning id`,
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
      await tx.execute(sql`select ${RECIPIENT_COLUMNS} from core.recipients r join core.addresses a on a.id = r.address_id where r.id = ${id}::uuid`)
    ).rows[0] as Raw | undefined;
    return r ? recipientOut(r) : null;
  }

  updateRecipient(
    actor: Actor,
    id: string,
    v: { name: string; phone: string; address: string; landmark: string; locale: Locale | null },
  ): Promise<SavedRecipient | null> {
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`update core.recipients r set name = ${v.name}, phone_e164 = ${v.phone}, locale = coalesce(${v.locale}::text, r.locale)
              where r.id = ${id}::uuid and r.archived_at is null
              returning r.address_id`,
        )
      ).rows[0] as Raw | undefined;
      if (!r) return null;
      await tx.execute(
        sql`update core.addresses set line = ${v.address}, landmark = ${v.landmark}
            where id = ${r.address_id as string}::uuid and archived_at is null`,
      );
      return this.read(tx, id);
    });
  }

  archiveRecipient(actor: Actor, id: string, at: Date): Promise<boolean> {
    const when = sql`${at.toISOString()}::timestamptz`;
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`update core.recipients r set archived_at = ${when} where r.id = ${id}::uuid and r.archived_at is null returning r.address_id`,
        )
      ).rows[0] as Raw | undefined;
      if (r) {
        // The recipient and its own address row go together.
        await tx.execute(sql`update core.addresses set archived_at = ${when} where id = ${r.address_id as string}::uuid and archived_at is null`);
        return true;
      }
      return (await tx.execute(sql`select 1 from core.recipients where id = ${id}::uuid`)).rows.length > 0;
    });
  }
}
