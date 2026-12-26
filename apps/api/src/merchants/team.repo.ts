import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { newLocation, PIN_COLUMNS, pinOut, pointOf } from "../me/me.repo.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type { PickupPoint, PointValue, TeamMember, TeamPort, TeamRole } from "./team.service.ts";

type Raw = Record<string, unknown>;

/** What 0076 raises, as the API's own error: the last admin (409), a taken phone or e-mail (R101), P0002 and 42501. */
const teamErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  if (code === "55000" && pgHint(error) === "lastAdmin")
    return new ApiError("STATE_CONFLICT", [{ name: "role", reason: "lastAdmin" }]);
  if (code === "23505") {
    const e = error as { cause?: { constraint?: string; detail?: string } };
    const email = /email/i.test(`${e.cause?.constraint ?? ""} ${e.cause?.detail ?? ""}`);
    return new ApiError("RULE_REFUSED", [
      { name: email ? "email" : "phone", reason: email ? "emailTaken" : "phoneTaken" },
    ]);
  }
  return definerErrorOf(error);
};

const member = (r: Raw): TeamMember => ({
  account_id: r.account_id as string,
  name: r.name as string | null,
  phone: r.phone as string,
  email: r.email as string | null,
  role: r.role as TeamRole,
  password_set: r.password_set as boolean,
  joined_at: new Date(r.joined_at as string).toISOString(),
});
const point = (r: Raw): PickupPoint => ({
  id: r.id as string,
  label: (r.label as string | null) ?? "",
  text: r.line as string,
  landmark: r.landmark as string,
  pin: pinOut(r),
  is_default: r.is_default as boolean,
});

const members = async (tx: Tx, accountId: string | null): Promise<TeamMember[]> =>
  (await tx.execute(sql`select * from core.team_members(${accountId}::uuid)`)).rows.map((r) =>
    member(r as Raw),
  );

/** A pickup point of the actor's company that is not deleted (the RLS is the second line). */
export const ownPoint = (actor: Actor) =>
  sql`a.owner_company_id = ${actor.accountId}::uuid and a.is_pickup_point`;

export class TeamRepo implements TeamPort {
  constructor(private readonly db: Db) {}

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw teamErrorOf(error) ?? error;
    }
  }

  /** The write of a team admin (EX12): the check and the company's team lock come first in the same transaction. */
  private asAdmin<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.run(actor, async (tx) => {
      await tx.execute(sql`select core.team_actor(true)`);
      return fn(tx);
    });
  }

  private audit(tx: Tx, actor: Actor, action: string, accountId: string) {
    return tx.execute(
      sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
          values (${actor.userId}::uuid, ${actor.role}, ${action}, 'account', ${accountId}, '{}'::jsonb)`,
    );
  }

  async assertAdmin(actor: Actor): Promise<void> {
    await this.asAdmin(actor, async () => undefined);
  }

  list(actor: Actor): Promise<TeamMember[]> {
    return this.run(actor, (tx) => members(tx, null));
  }

  invite(
    actor: Actor,
    v: { name: string; phone: string; email: string | null; role: TeamRole },
    at: Date,
  ): Promise<TeamMember> {
    return this.run(actor, async (tx) => {
      const id = (
        (
          await tx.execute(
            sql`select core.invite_member(${v.name}, ${v.phone}, ${v.email}, ${v.role}, ${at.toISOString()}::timestamptz) as id`,
          )
        ).rows[0] as { id: string }
      ).id;
      await this.audit(tx, actor, "team.member_invited", id);
      return (await members(tx, id))[0]!;
    });
  }

  setRole(actor: Actor, accountId: string, role: TeamRole): Promise<TeamMember> {
    return this.run(actor, async (tx) => {
      await tx.execute(sql`select core.set_member_role(${accountId}::uuid, ${role})`);
      await this.audit(tx, actor, "team.role_set", accountId);
      return (await members(tx, accountId))[0]!;
    });
  }

  async remove(actor: Actor, accountId: string, at: Date): Promise<void> {
    await this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.remove_member(${accountId}::uuid, ${at.toISOString()}::timestamptz) as removed`,
      );
      if ((r.rows[0] as { removed: boolean }).removed)
        await this.audit(tx, actor, "team.member_removed", accountId);
    });
  }

  listPoints(actor: Actor): Promise<PickupPoint[]> {
    return this.run(actor, async (tx) => {
      await tx.execute(sql`select core.team_actor(false)`);
      const r = await tx.execute(
        sql`select a.id, a.label, a.line, a.landmark, a.is_default, ${PIN_COLUMNS} from core.addresses a
             where ${ownPoint(actor)} and a.archived_at is null order by a.created_at, a.id`,
      );
      return r.rows.map((x) => point(x as Raw));
    });
  }

  createPoint(actor: Actor, v: PointValue, at: Date): Promise<PickupPoint> {
    return this.asAdmin(actor, async (tx) => {
      const r = await tx.execute(
        sql`insert into core.addresses as a (owner_company_id, label, line, landmark, location, is_pickup_point, created_at)
            values (${actor.accountId}::uuid, ${v.label}, ${v.text}, ${v.landmark}, ${pointOf(v.pin)}, true, ${at.toISOString()}::timestamptz)
            returning a.id, a.label, a.line, a.landmark, a.is_default, ${PIN_COLUMNS}`,
      );
      return point(r.rows[0] as Raw);
    });
  }

  updatePoint(actor: Actor, id: string, v: PointValue): Promise<PickupPoint | null> {
    return this.asAdmin(actor, async (tx) => {
      const r = await tx.execute(
        sql`update core.addresses a set label = ${v.label}, line = ${v.text}, landmark = ${v.landmark},
                   location = ${newLocation(v.pin, v.text)}
             where a.id = ${id}::uuid and ${ownPoint(actor)} and a.archived_at is null
             returning a.id, a.label, a.line, a.landmark, a.is_default, ${PIN_COLUMNS}`,
      );
      return r.rows[0] ? point(r.rows[0] as Raw) : null;
    });
  }

  /** Clear, then set: the company lock of asAdmin keeps two of these apart. Nothing changes when the point is not found. */
  setDefaultPoint(actor: Actor, id: string): Promise<boolean> {
    return this.asAdmin(actor, async (tx) => {
      const own = await tx.execute(
        sql`select 1 from core.addresses a where a.id = ${id}::uuid and ${ownPoint(actor)} and a.archived_at is null`,
      );
      if (own.rows.length === 0) return false;
      await tx.execute(
        sql`update core.addresses a set is_default = false where ${ownPoint(actor)} and a.is_default and a.id <> ${id}::uuid`,
      );
      await tx.execute(
        sql`update core.addresses a set is_default = true where a.id = ${id}::uuid and ${ownPoint(actor)}`,
      );
      return true;
    });
  }

  archivePoint(actor: Actor, id: string, at: Date): Promise<boolean> {
    return this.asAdmin(actor, async (tx) => {
      const done = await tx.execute(
        sql`update core.addresses a set archived_at = ${at.toISOString()}::timestamptz, is_default = false
             where a.id = ${id}::uuid and ${ownPoint(actor)} and a.archived_at is null returning a.id`,
      );
      if (done.rows.length > 0) return true;
      // Already deleted (204 again) or not the company's (404).
      const own = await tx.execute(
        sql`select 1 from core.addresses a where a.id = ${id}::uuid and ${ownPoint(actor)}`,
      );
      return own.rows.length > 0;
    });
  }
}
