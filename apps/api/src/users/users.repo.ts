import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { TIMED_CURSOR } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import type {
  ChangeListQuery,
  Link,
  LiveInvitation,
  RoleChange,
  RoleChangePage,
  StaffRole,
  StaffUser,
  StaffUserCreate,
  StaffUserPage,
  StaffUserUpdate,
  UserListQuery,
  UsersPort,
} from "./users.service.ts";

type Raw = Record<string, unknown>;

const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);

/** What the definers of 0089 raise, as the API's own error (the contract's table). */
export const userErrorOf = (error: unknown): ApiError | undefined => {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "CN001")
    return new ApiError("SAME_ACTOR", [{ name: "status", reason: hint ?? "requestedBySelf" }]);
  if (code === "55000" && hint === "ownRole") return conflict("role", "ownAccount");
  if (code === "55000" && hint === "ownActive") return conflict("active", "ownAccount");
  if (code === "55000" && hint === "lastManagement") return conflict("active", hint);
  if (code === "55000") return conflict("status", hint ?? "stale");
  if (code === "23505") {
    const e = error as { cause?: { constraint?: string } };
    if (e.cause?.constraint === "accounts_email_key")
      return new ApiError("RULE_REFUSED", [{ name: "email", reason: "emailTaken" }]);
  }
  return definerErrorOf(error);
};

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

const cursorOf = (at: unknown, id: unknown): string =>
  Buffer.from(`${at as string}|${id as string}`, "utf8").toString("base64url");
/** `null`: not a cursor this route gave. */
const decodeCursor = (cursor: string): { at: string; id: string } | null => {
  const m = TIMED_CURSOR.exec(Buffer.from(cursor, "base64url").toString("utf8"));
  return m && isStorableTimestamp(m[1]!) ? { at: m[1]!, id: m[2]! } : null;
};

/** An array of SQL parameters. */
const textArray = (values: string[] | undefined): SQL =>
  values?.length
    ? sql`array[${sql.join(
        values.map((v) => sql`${v}`),
        sql`, `,
      )}]::text[]`
    : sql`null::text[]`;

const change = (r: Raw): RoleChange => ({
  id: r.id as string,
  user_id: r.account_id as string,
  user_name: r.user_name as string | null,
  user_email: r.user_email as string | null,
  role_before: (r.role_before as StaffRole | null) ?? null,
  role_after: r.role_after as StaffRole,
  opens_account: r.opens_account as boolean,
  status: r.status as RoleChange["status"],
  requested_by: r.requested_by as string,
  requested_by_name: r.requested_by_name as string | null,
  requested_at: iso(r.requested_at)!,
  approved_by: (r.approved_by as string | null) ?? null,
  approved_by_name: (r.approved_by_name as string | null) ?? null,
  approved_at: iso(r.approved_at),
});

const CHANGE_COLUMNS = sql`c.id, c.account_id, a.full_name as user_name, a.email as user_email, c.role_before, c.role_after, c.opens_account,
  c.status,
  c.requested_by, rq.full_name as requested_by_name, c.requested_at, c.approved_by, ap.full_name as approved_by_name, c.approved_at,
  to_char(c.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at`;
// The names are those of the accounts today. Who reads a request (admin, management) reads every account (RLS of 0001).
const CHANGE_FROM = sql`gestion.role_changes c join core.accounts a on a.id = c.account_id
  left join core.accounts rq on rq.id = c.requested_by left join core.accounts ap on ap.id = c.approved_by`;

/** The staff rows of the definer (admin only) with their pending request (RLS), in the shape of the contract. */
async function users(
  tx: Tx,
  q: {
    id?: string;
    role?: string[];
    status?: string[];
    after?: { at: string; id: string };
    limit: number;
  },
): Promise<{ user: StaffUser; cursor: string }[]> {
  const rows = (
    await tx.execute(sql`
      select u.*, to_char(u.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as user_cursor,
             c.id as change_id, c.role_before, c.role_after, c.opens_account,
             c.status as change_status, c.requested_by, rq.full_name as requested_by_name, c.requested_at
        from core.staff_user_rows(${q.id ?? null}::uuid, ${textArray(q.role)}, ${textArray(q.status)},
               ${q.after?.at ?? null}::timestamptz, ${q.after?.id ?? null}::uuid, ${q.limit}::integer) u
        left join gestion.role_changes c on c.account_id = u.id and c.status = 'pending'
        left join core.accounts rq on rq.id = c.requested_by
       order by u.created_at, u.id`)
  ).rows as Raw[];
  return rows.map((r) => ({
    cursor: cursorOf(r.user_cursor, r.id),
    user: {
      id: r.id as string,
      name: r.name as string | null,
      email: r.email as string | null,
      role: r.role as StaffRole,
      status: r.status as StaffUser["status"],
      two_factor: r.two_factor as StaffUser["two_factor"],
      last_sign_in_at: iso(r.last_sign_in_at),
      invitation: r.invitation_sent_at
        ? { sent_at: iso(r.invitation_sent_at)!, expires_at: iso(r.invitation_expires_at)! }
        : null,
      pending_role_change: r.change_id
        ? change({
            ...r,
            id: r.change_id,
            account_id: r.id,
            user_name: r.name,
            user_email: r.email,
            status: r.change_status,
          })
        : null,
      created_at: iso(r.created_at)!,
    },
  }));
}

const one = async (tx: Tx, id: string): Promise<StaffUser> =>
  (await users(tx, { id, limit: 1 }))[0]!.user;

const at = (d: Date) => sql`${d.toISOString()}::timestamptz`;

export class UsersRepo implements UsersPort {
  constructor(private readonly db: Db) {}

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, fn);
    } catch (error) {
      throw error instanceof ApiError ? error : (userErrorOf(error) ?? error);
    }
  }

  async list(actor: Actor, q: UserListQuery): Promise<StaffUserPage | "badCursor"> {
    const after = q.cursor ? decodeCursor(q.cursor) : undefined;
    if (after === null) return "badCursor";
    return this.run(actor, async (tx) => {
      const found = await users(tx, {
        role: q.role,
        status: q.status,
        after,
        limit: q.limit + 1,
      });
      const page = found.slice(0, q.limit);
      return {
        items: page.map((x) => x.user),
        next_cursor: found.length > q.limit ? page[page.length - 1]!.cursor : null,
      };
    });
  }

  create(actor: Actor, body: Required<StaffUserCreate>, link: Link): Promise<StaffUser> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select new_id from core.create_staff_user(${body.name}, ${body.email}, ${body.role}, ${body.locale},
              ${link.token}, ${at(link.expiresAt)}, ${at(link.at)})`,
      );
      return one(tx, (r.rows[0] as { new_id: string }).new_id);
    });
  }

  update(
    actor: Actor,
    id: string,
    body: StaffUserUpdate,
    link: Link,
    onInvite: () => Promise<void>,
  ): Promise<StaffUser> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.update_staff_user(${id}::uuid, ${body.name ?? null}, ${body.role ?? null}, ${body.active ?? null}::boolean,
              ${link.token}, ${at(link.expiresAt)}, ${at(link.at)}) as invited`,
      );
      if ((r.rows[0] as { invited: boolean }).invited) await onInvite();
      return one(tx, id);
    });
  }

  resend(actor: Actor, id: string, link: Link): Promise<StaffUser> {
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.resend_staff_invitation(${id}::uuid, ${link.token}, ${at(link.expiresAt)}, ${at(link.at)})`,
      );
      return one(tx, id);
    });
  }

  approve(actor: Actor, id: string, link: Link): Promise<RoleChange> {
    return this.run(actor, async (tx) => {
      try {
        await tx.execute(
          sql`select core.approve_role_change(${id}::uuid, ${link.token}, ${at(link.expiresAt)}, ${at(link.at)})`,
        );
      } catch (error) {
        // Here the refused thing is the request (`status`, as lastAdmin), not an `active` field.
        if (pgHint(error) === "lastManagement") throw conflict("status", "lastManagement");
        throw error;
      }
      const r = await tx.execute(
        sql`select ${CHANGE_COLUMNS} from ${CHANGE_FROM} where c.id = ${id}::uuid`,
      );
      return change(r.rows[0] as Raw);
    });
  }

  refuse(actor: Actor, id: string, when: Date): Promise<RoleChange> {
    return this.run(actor, async (tx) => {
      await tx.execute(sql`select core.refuse_role_change(${id}::uuid, ${at(when)})`);
      const r = await tx.execute(
        sql`select ${CHANGE_COLUMNS} from ${CHANGE_FROM} where c.id = ${id}::uuid`,
      );
      return change(r.rows[0] as Raw);
    });
  }

  async listChanges(actor: Actor, q: ChangeListQuery): Promise<RoleChangePage | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    if (q.status?.length) conds.push(sql`c.status = any(${textArray(q.status)})`);
    if (q.cursor) {
      const after = decodeCursor(q.cursor);
      if (!after) return "badCursor";
      conds.push(sql`(c.requested_at, c.id) < (${after.at}::timestamptz, ${after.id}::uuid)`);
    }
    return this.run(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select ${CHANGE_COLUMNS} from ${CHANGE_FROM} where ${sql.join(conds, sql` and `)}
              order by c.requested_at desc, c.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(change),
        next_cursor: found.length > q.limit && last ? cursorOf(last.cursor_at, last.id) : null,
      };
    });
  }

  private async anonymous<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withNoActor(fn);
    } catch (error) {
      throw userErrorOf(error) ?? error;
    }
  }

  invitation(token: string, now: Date): Promise<LiveInvitation | null> {
    return this.anonymous(async (tx) => {
      const r = (
        await tx.execute(sql`select * from core.staff_invitation_open(${token}, ${at(now)})`)
      ).rows[0] as Raw | undefined;
      return r
        ? {
            accountId: r.account_id as string,
            name: r.name as string | null,
            email: r.email as string,
            role: r.role as StaffRole,
            expiresAt: new Date(r.expires_at as string),
            secretEnc: r.secret_enc ? Buffer.from(r.secret_enc as Buffer) : null,
          }
        : null;
    });
  }

  setSecret(token: string, secretEnc: Buffer, now: Date): Promise<Buffer | null> {
    return this.anonymous(async (tx) => {
      const r = (
        await tx.execute(
          sql`select core.staff_invitation_secret(${token}, ${secretEnc}, ${at(now)}) as s`,
        )
      ).rows[0] as { s: Buffer | null };
      return r.s ? Buffer.from(r.s) : null;
    });
  }

  accept(
    token: string,
    passwordHash: string,
    secretEnc: Buffer,
    step: number,
    now: Date,
  ): Promise<boolean> {
    return this.anonymous(async (tx) => {
      const r = (
        await tx.execute(
          sql`select core.accept_staff_invitation(${token}, ${passwordHash}, ${secretEnc}, ${step}::bigint, ${at(now)}) as id`,
        )
      ).rows[0] as { id: string | null };
      return r.id !== null;
    });
  }
}
