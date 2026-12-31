import { sql } from "drizzle-orm";
import type { Db, Tx } from "../../db/index.ts";
import { pgCode, pgHint } from "../../db/retry.ts";
import { ApiError } from "../../http/errors.ts";
import type { Actor } from "../../http/session.ts";
import { definerErrorOf } from "../../orders/orders.repo.ts";
import { PROVISIONAL } from "../../provisional.ts";
import type { ApiKeyOut, ApiKeysPort, NewApiKey } from "./api-keys.service.ts";
import type { KeyHolder, PartnerKeyPort } from "./partner-keys.ts";

type Raw = Record<string, unknown>;

/** What 0152 and 0215 raise: a live key without an approved contract and the limit of working keys (422), P0002 and 42501. */
const keyErrorOf = (error: unknown): ApiError | undefined => {
  const hint = pgHint(error);
  if (pgCode(error) === "55000" && hint === "contractRequired")
    return new ApiError("RULE_REFUSED", [{ name: "mode", reason: hint }]);
  if (pgCode(error) === "55000" && hint === "tooManyKeys")
    return new ApiError("RULE_REFUSED", [{ name: "name", reason: hint }]);
  return definerErrorOf(error);
};

const iso = (v: unknown): string => new Date(v as string).toISOString();
const apiKey = (r: Raw): ApiKeyOut => ({
  id: r.id as string,
  name: r.name as string,
  mode: r.mode as ApiKeyOut["mode"],
  last4: r.last4 as string,
  created_at: iso(r.created_at),
  last_used_at: r.last_used_at == null ? null : iso(r.last_used_at),
  revoked_at: r.revoked_at == null ? null : iso(r.revoked_at),
});

const keysOf = async (tx: Tx): Promise<ApiKeyOut[]> =>
  (await tx.execute(sql`select * from core.api_keys_of()`)).rows.map((r) => apiKey(r as Raw));

export class ApiKeysRepo implements ApiKeysPort, PartnerKeyPort {
  constructor(private readonly db: Db) {}

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw keyErrorOf(error) ?? error;
    }
  }

  /** The name, the mode and the last 4 characters: never the key or its hash. */
  private audit(
    tx: Tx,
    actor: Actor,
    action: string,
    k: Pick<ApiKeyOut, "id" | "name" | "mode" | "last4">,
  ) {
    const details = JSON.stringify({ name: k.name, mode: k.mode, last4: k.last4 });
    return tx.execute(
      sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
          values (${actor.userId}::uuid, ${actor.role}, ${action}, 'api_key', ${k.id}, ${details}::jsonb)`,
    );
  }

  list(actor: Actor): Promise<ApiKeyOut[]> {
    return this.run(actor, keysOf);
  }

  create(actor: Actor, k: NewApiKey, at: Date): Promise<string> {
    return this.run(actor, async (tx) => {
      const id = (
        (
          await tx.execute(
            sql`select core.create_api_key(${k.name}, ${k.mode}, ${k.hash}, ${k.last4}, ${at.toISOString()}::timestamptz,
                  ${PROVISIONAL.apiKeysPerCompany}::integer) as id`,
          )
        ).rows[0] as { id: string }
      ).id;
      await this.audit(tx, actor, "team.api_key_created", { ...k, id });
      return id;
    });
  }

  async revoke(actor: Actor, id: string, at: Date): Promise<void> {
    await this.run(actor, async (tx) => {
      // EX13: the admin check and the company's team lock first, so what is read is what is revoked.
      await tx.execute(sql`select core.team_actor(true)`);
      const before = (await keysOf(tx)).find((k) => k.id === id.toLowerCase());
      const r = await tx.execute(
        sql`select core.revoke_api_key(${id}::uuid, ${at.toISOString()}::timestamptz) as revoked`,
      );
      // A working key is always in the list (there are at most 10, listed first).
      if ((r.rows[0] as { revoked: boolean }).revoked && before)
        await this.audit(tx, actor, "team.api_key_revoked", before);
    });
  }

  /** SEC3 (R104): asked as the member of the company that `actor` is. */
  contractApproved(actor: Actor): Promise<boolean> {
    return this.db.withActor(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.company_has_approved_contract(${actor.accountId}::uuid) as ok`,
      );
      return (r.rows[0] as { ok: boolean }).ok;
    });
  }

  /** The lookup of a partner request: nobody is signed in, the hash is the proof. */
  async holderOf(hash: string, at: Date): Promise<KeyHolder | null> {
    const r = await this.db.withNoActor((tx) =>
      tx.execute(
        sql`select * from core.partner_key_actor(${hash}, ${at.toISOString()}::timestamptz)`,
      ),
    );
    const row = r.rows[0] as Raw | undefined;
    return row
      ? {
          companyId: row.company_id as string,
          accountId: row.account_id as string,
          mode: row.mode as KeyHolder["mode"],
        }
      : null;
  }
}
