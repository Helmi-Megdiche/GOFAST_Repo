import { sql, type SQL } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import type {
  AuditCheck,
  AuditFiltersOut,
  AuditListIn,
  AuditListOut,
  AuditPeriod,
  AuditPort,
} from "./audit.service.ts";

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

/** The entries `e` of a period: the days are days in Africa/Tunis, both included. */
const inPeriod = (from: string | undefined, to: string | undefined): SQL[] => {
  const conds: SQL[] = [sql`true`];
  if (from) conds.push(sql`e.at >= (${from}::date)::timestamp at time zone 'Africa/Tunis'`);
  if (to) conds.push(sql`e.at < ((${to}::date + 1)::timestamp at time zone 'Africa/Tunis')`);
  return conds;
};

/** The keys of a change that hold the account of a driver or of a staff member. */
const PERSON_KEYS = ["driver_id", "assignee_id"];

const isObject = (v: unknown): v is Raw => typeof v === "object" && v !== null;

/** The accounts an entry points to, in its details or on either side of its change. */
export const peopleOf = (details: unknown): string[] => {
  if (!isObject(details)) return [];
  const ids = [details, details.before, details.after]
    .filter(isObject)
    .flatMap((side) => PERSON_KEYS.map((key) => side[key]))
    .filter((id): id is string => typeof id === "string" && UUID.test(id));
  return [...new Set(ids)];
};

const namesOf = (details: unknown, people: Map<string, string>) => {
  const known = peopleOf(details).flatMap((id) => {
    const name = people.get(id);
    return name === undefined ? [] : [[id, name] as const];
  });
  return known.length === 0 ? {} : { names: Object.fromEntries(known) };
};

const item = (r: Raw, people: Map<string, string>): AuditListOut["items"][number] => ({
  id: r.id as string,
  at: shownAt(r.at as string | null),
  actor_id: (r.actor_id as string | null) ?? null,
  actor_name: (r.actor_name as string | null) ?? null,
  actor_role: (r.actor_role as string | null) ?? null,
  action: r.action as string,
  entity: r.entity as string,
  entity_id: (r.entity_id as string | null) ?? null,
  details: r.details as Record<string, unknown>,
  ...namesOf(r.details, people),
  request_id: (r.request_id as string | null) ?? null,
  intact: r.intact as boolean,
});

/** ADM1: reads of the audit log under the actor (RLS of 0003 and 0080); no definer. */
export class AuditRepo implements AuditPort {
  constructor(private readonly db: Db) {}

  async list(actor: Actor, q: AuditListIn): Promise<AuditListOut | "badCursor"> {
    const conds = inPeriod(q.from, q.to);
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
      const ids = [...new Set(page.flatMap((r) => peopleOf(r.details)))];
      const people = new Map(
        ids.length === 0
          ? []
          : (
              await tx.execute(
                sql`select id, full_name from core.accounts
                     where id = any(${`{${ids.join(",")}}`}::uuid[]) and kind = 'staff' and full_name is not null`,
              )
            ).rows.map((r) => [r.id as string, r.full_name as string] as const),
      );
      const last = page[page.length - 1];
      return {
        items: page.map((r) => item(r, people)),
        next_cursor:
          found.length > q.limit && last
            ? Buffer.from(last.id as string, "utf8").toString("base64url")
            : null,
      };
    });
  }

  // One statement: the period is read once, and the role once (0080). `kind` and the name are those of the account today.
  filters(actor: Actor, q: AuditPeriod): Promise<AuditFiltersOut> {
    return this.db.withActor(actor, async (tx) => {
      const r = (
        await tx.execute(sql`
          with p as materialized (
            select e.actor_id, e.action, e.entity from gestion.audit_events e
             where ${sql.join(inPeriod(q.from, q.to), sql` and `)})
          select (select coalesce(json_agg(json_build_object('id', a.id, 'name', a.full_name)
                                           order by a.full_name nulls last, a.id), '[]')
                    from core.accounts a
                   where a.kind = 'staff' and a.id in (select actor_id from p)) as actors,
                 array(select distinct action collate "C" as code from p order by code) as actions,
                 array(select distinct entity collate "C" as code from p order by code) as entities`)
      ).rows[0] as AuditFiltersOut;
      return { actors: r.actors, actions: r.actions, entities: r.entities };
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
