import { isStorableTimestamp } from "@fastgo/domain";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type { AuditCheck, AuditListIn, AuditListOut, AuditPort } from "./audit.service.ts";

type Raw = Record<string, unknown>;

// `at|id`, with the microseconds of the database: the entries of one transaction share their time.
const CURSOR =
  /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

const item = (r: Raw): AuditListOut["items"][number] => ({
  id: r.id as string,
  at: new Date(r.at as string).toISOString(),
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
    if (q.cursor) {
      const m = CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      conds.push(sql`(e.at, e.id) < (${m[1]}::timestamptz, ${m[2]}::uuid)`);
    }
    return this.db.withActor(actor, async (tx) => {
      const found = (
        await tx.execute(
          sql`select e.id, e.at, e.actor_id, a.full_name as actor_name, e.actor_role, e.action, e.entity, e.entity_id, e.details,
                     e.request_id,
                     to_char(e.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at,
                     gestion.audit_fingerprint(e.id, e.at, e.actor_id, e.actor_role, e.action, e.entity, e.entity_id, e.details,
                       e.request_id) = e.fingerprint and (s.fingerprint is null or s.fingerprint = e.fingerprint) as intact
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
            ? Buffer.from(`${last.cursor_at as string}|${last.id as string}`, "utf8").toString(
                "base64url",
              )
            : null,
      };
    });
  }

  check(actor: Actor): Promise<AuditCheck> {
    return this.db.withActor(actor, async (tx) => {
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
