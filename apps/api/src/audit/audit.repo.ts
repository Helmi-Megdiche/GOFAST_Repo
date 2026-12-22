import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { AuditCheck, AuditListIn, AuditListOut, AuditPort } from "./audit.service.ts";

type Raw = Record<string, unknown>;

// The cursor is the id of the last entry of the page; its time is read back from the log, to the microsecond.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** PROVISIONAL (ADM1): the check reads the whole log, so it gets more than the 10 s of an ordinary statement. */
const CHECK_TIMEOUT_MS = 60_000;

/** The log must stay readable when an entry was forged with a time no date can carry (infinity, BC): the nearest one is shown. */
export const shownAt = (at: string | null): string => {
  // PostgreSQL writes `2026-12-22 04:00:00.123+00`; a year past 9999 has more digits, and one before Christ ends in BC.
  const m = /^(\d{4})-(\d\d-\d\d) ([\d:.]+)([+-]\d\d)(:\d\d)?$/.exec(at ?? "");
  const d = new Date(m ? `${m[1]}-${m[2]}T${m[3]}${m[4]}${m[5] ?? ":00"}` : NaN);
  if (!Number.isNaN(d.getTime())) return d.toISOString();
  return at === null || /^-|BC$/.test(at) ? "0001-01-01T00:00:00.000Z" : "9999-12-31T23:59:59.999Z";
};

const item = (r: Raw): AuditListOut["items"][number] => ({
  id: r.id as string,
  at: shownAt(r.at as string | null),
  actor_id: (r.actor_id as string | null) ?? null,
  actor_name: (r.actor_name as string | null) ?? null,
  actor_role: (r.actor_role as string | null) ?? null,
  action: r.action as string,
  entity: r.entity as string,
  entity_id: (r.entity_id as string | null) ?? null,
  details: r.details as Record<string, unknown>,
  request_id: (r.request_id as string | null) ?? null,
  intact: r.intact as boolean,
});

/** ADM1: reads of the audit log under the actor (RLS of 0003 and 0080); no definer. */
export class AuditRepo implements AuditPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: AuditListIn): Promise<AuditListOut | "badCursor"> {
    const conds: SQL[] = [sql`true`];
    // The days are days in Africa/Tunis, both included.
    if (q.from) conds.push(sql`e.at >= (${q.from}::date)::timestamp at time zone 'Africa/Tunis'`);
    if (q.to) conds.push(sql`e.at < ((${q.to}::date + 1)::timestamp at time zone 'Africa/Tunis')`);
    if (q.actorId) conds.push(sql`e.actor_id = ${q.actorId}::uuid`);
    if (q.action !== undefined) conds.push(sql`e.action = ${q.action}`);
    if (q.entity !== undefined) conds.push(sql`e.entity = ${q.entity}`);
    if (q.entityId !== undefined) conds.push(sql`e.entity_id = ${q.entityId}`);
    const after = q.cursor ? Buffer.from(q.cursor, "base64url").toString("utf8") : undefined;
    if (after !== undefined && !UUID.test(after)) return "badCursor";
    return this.db.withActor(actor, async (tx) => {
      if (after !== undefined) {
        const last = await tx.execute(
          sql`select 1 from gestion.audit_events where id = ${after}::uuid`,
        );
        if (last.rows.length === 0) return "badCursor" as const;
        conds.push(
          sql`(e.at, e.id) < ((select c.at from gestion.audit_events c where c.id = ${after}::uuid), ${after}::uuid)`,
        );
      }
      const found = (
        await tx.execute(
          sql`select e.id, e.at::text as at, e.actor_id, a.full_name as actor_name, e.actor_role, e.action, e.entity, e.entity_id, e.details,
                     e.request_id,
                     gestion.audit_fingerprint(e.id, e.at, e.actor_id, e.actor_role, e.action, e.entity, e.entity_id, e.details,
                       e.request_id) is not distinct from e.fingerprint and (s.event_id is null or s.fingerprint is not distinct from e.fingerprint) as intact
                from gestion.audit_events e
                left join core.accounts a on a.id = e.actor_id
                left join gestion.audit_seals s on s.event_id = e.id
               where ${sql.join(conds, sql` and `)}
               order by e.at desc, e.id desc limit ${q.limit + 1}`,
        )
      ).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        items: page.map(item),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(last.id as string, "utf8").toString("base64url")
            : null,
      };
    });
  }

  check(actor: Actor): Promise<AuditCheck> {
    return this.db.withActor(actor, async (tx) => {
      await tx.execute(
        sql`select set_config('statement_timeout', ${String(CHECK_TIMEOUT_MS)}, true)`,
      );
      const r = (await tx.execute(sql`select * from gestion.audit_integrity()`)).rows[0] as Raw;
      return {
        events: Number(r.events),
        sealed: Number(r.sealed),
        waiting: Number(r.waiting),
        altered: Number(r.altered),
        missing: Number(r.missing),
        brokenLinks: Number(r.broken_links),
        firstProblem: r.first_kind
          ? {
              kind: r.first_kind as NonNullable<AuditCheck["firstProblem"]>["kind"],
              event_id: r.first_event_id as string,
              link: r.first_link === null ? null : Number(r.first_link),
            }
          : null,
        head:
          r.head_link === null
            ? null
            : { link: Number(r.head_link), fingerprint: r.head_fingerprint as string },
        checkedAt: new Date(r.checked_at as string).toISOString(),
      };
    });
  }
}
