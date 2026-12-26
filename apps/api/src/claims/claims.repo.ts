import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { attachmentErrorOf, type TicketAttachment } from "./attachments.service.ts";
import type { ClaimMessageRow, ClaimPage, ClaimRow, ClaimsPort } from "./claims.service.ts";
import { isDbFault } from "./db-fault.ts";
import type { Report, ReportDates } from "./finding.ts";

type Raw = Record<string, unknown>;

/** The pg error code, wrapped by the driver in `cause`. */
const pgCode = (error: unknown): string | undefined => {
  const e = error as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
};
/**
 * What the definers raise on purpose: no_data_found (P0002) for an unknown or foreign order or claim, insufficient_privilege (42501) for a
 * caller whose stored account is not an active customer (closed by a close that committed first, B2). Anything else is a 500, a 42501
 * that Postgres raised itself included (GH-239).
 */
async function definer<T, N>(run: () => Promise<T>, notFound: N): Promise<T | N> {
  try {
    return await run();
  } catch (error) {
    const code = pgCode(error);
    if (code === "P0002") return notFound;
    if (isDbFault(error)) throw error;
    if (code === "42501") throw new ApiError("ACCESS_DENIED");
    throw attachmentErrorOf(error) ?? error;
  }
}

/**
 * The caller's claims, written in the query as well as in the RLS (S4): the order's CURRENT owner, or the company the session names for a
 * merchant. The policy's `core.staff_reads_customers()` arm is one no index serves; the explicit owner lets the planner use the order's
 * owner index.
 */
const ownOrder = (actor: Actor) =>
  actor.role === "merchant"
    ? sql`o.owner_company_id = ${actor.accountId}::uuid`
    : sql`o.owner_account_id = ${actor.userId}::uuid`;

/** A `uuid[]` literal for the definers: the ids have passed the contract's format. */
export const uuids = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

/**
 * R801, in the transaction of the insert: the order's dates on the stored account (`core.claim_report_facts`), then the service's judgment,
 * which throws the refusal. Gives what to write; all NULL for a claim that states no finding.
 */
export async function judged(tx: Tx, orderCode: string, report: Report | undefined) {
  if (!report) return { foundOn: null, foundTime: null, lateReason: null };
  const r = (
    await tx.execute(
      sql`select o_ordered_at, o_picked_up_at, o_delivered_at, o_loss_validated_at, o_report_delay_hours from core.claim_report_facts(${orderCode})`,
    )
  ).rows[0] as Raw | undefined;
  const dateOrNull = (v: unknown) => (v ? new Date(v as string) : null);
  const dates: ReportDates | null = r
    ? {
        orderedAt: new Date(r.o_ordered_at as string),
        pickedUpAt: dateOrNull(r.o_picked_up_at),
        deliveredAt: dateOrNull(r.o_delivered_at),
        lossValidatedAt: dateOrNull(r.o_loss_validated_at),
        reportDelayHours: Number(r.o_report_delay_hours),
      }
    : null;
  return { ...report.finding, ...report.judge(dates) };
}

/** The files of the messages the caller reads, by message (`core.claim_attachments`, never of an internal note). */
async function attachmentsOf(tx: Tx, ref: string): Promise<Map<string, TicketAttachment[]>> {
  const out = new Map<string, TicketAttachment[]>();
  const { rows } = await tx.execute(
    sql`select o_message, o_id, o_name, o_mime, o_size from core.claim_attachments(${ref})`,
  );
  for (const r of rows as Raw[]) {
    const of = out.get(r.o_message as string) ?? [];
    of.push({
      id: r.o_id as string,
      name: r.o_name as string,
      content_type: r.o_mime as TicketAttachment["content_type"],
      size_bytes: r.o_size as number,
    });
    out.set(r.o_message as string, of);
  }
  return out;
}

const CLAIM_COLUMNS = sql`t.ref, o.tracking_number, t.category, t.status, t.closed_at, t.first_closed_at, t.created_at, t.updated_at,
  t.claim_reopen_days, t.claim_answer_hours, o.claim_report_delay_hours,
  t.found_on::text as found_on, to_char(t.found_time, 'HH24:MI') as found_time`;
const claimOut = (r: Raw): ClaimRow => ({
  ref: r.ref as string,
  orderCode: r.tracking_number as string,
  category: r.category as string,
  status: r.status as ClaimRow["status"],
  closedAt: r.closed_at ? new Date(r.closed_at as string) : null,
  firstClosedAt: r.first_closed_at ? new Date(r.first_closed_at as string) : null,
  createdAt: new Date(r.created_at as string),
  updatedAt: new Date(r.updated_at as string),
  foundOn: r.found_on as string | null,
  foundTime: r.found_time as string | null,
  reopenDays: r.claim_reopen_days as number,
  answerHours: r.claim_answer_hours as number,
  reportDelayHours: r.claim_report_delay_hours as number,
});

/** `updated_at|ref`, the time with microseconds in UTC so no precision is lost. No personal data. */
const CLAIM_CURSOR = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z)\|(T-[0-9]{4,})$/;

/** The list statement: the caller's claims, newest change first, after the cursor's row. */
const listClaimsQuery = (actor: Actor, limit: number, after: { at: string; ref: string } | null) =>
  sql`select ${CLAIM_COLUMNS}, to_char(t.updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_cursor
      from core.tickets t join core.orders o on o.id = t.order_id
      where t.category <> 'contact' and ${ownOrder(actor)}
        ${after ? sql`and (t.updated_at, t.ref) < (${after.at}::timestamptz, ${after.ref})` : sql``}
      order by t.updated_at desc, t.ref desc limit ${limit + 1}`;

/**
 * GH-24: reads under the actor (RLS), writes through the definers of 0031 only (the app login has no INSERT or UPDATE on either table,
 * B1). The time of every write is the API clock (`p_at`, RV-08).
 */
export class ClaimsRepo implements ClaimsPort {
  constructor(private readonly db: Db) {}

  private run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.db.withActor(actor, fn);
  }

  async readAccount(actor: Actor): Promise<{ status: string } | null> {
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(sql`select status from core.accounts where id = ${actor.userId}::uuid`)
      ).rows[0] as Raw | undefined;
      return r ? { status: r.status as string } : null;
    });
  }

  create(
    actor: Actor,
    v: { orderCode: string; category: string; body: string; files: string[] },
    at: Date,
    report?: Report,
  ): Promise<{ outcome: "created"; ref: string } | { outcome: "orderNotFound" }> {
    return definer(
      () =>
        this.run(actor, async (tx) => {
          const stated = await judged(tx, v.orderCode, report);
          const r = (
            await tx.execute(
              sql`select core.create_claim(${v.orderCode}, ${v.category}, ${v.body}, ${at.toISOString()}::timestamptz,
                                            ${uuids(v.files)}, ${stated.foundOn}::date, ${stated.foundTime}::time) as ref`,
            )
          ).rows[0] as Raw;
          return { outcome: "created" as const, ref: r.ref as string };
        }),
      { outcome: "orderNotFound" as const },
    );
  }

  async list(
    actor: Actor,
    q: { limit: number; cursor?: string },
  ): Promise<ClaimPage | "badCursor"> {
    let after: { at: string; ref: string } | null = null;
    if (q.cursor) {
      const m = CLAIM_CURSOR.exec(Buffer.from(q.cursor, "base64url").toString("utf8"));
      // a pattern is not a date: 2026-13-45 or year 0000 would be a 500 from the cast
      if (!m || !isStorableTimestamp(m[1]!)) return "badCursor";
      after = { at: m[1]!, ref: m[2]! };
    }
    return this.run(actor, async (tx) => {
      const found = (await tx.execute(listClaimsQuery(actor, q.limit, after))).rows as Raw[];
      const page = found.slice(0, q.limit);
      const last = page[page.length - 1];
      return {
        rows: page.map(claimOut),
        nextCursor:
          found.length > q.limit && last
            ? Buffer.from(`${last.updated_cursor as string}|${last.ref as string}`).toString(
                "base64url",
              )
            : null,
      };
    });
  }

  /** The setting in force (0168). */
  claimsPerHour(actor: Actor): Promise<number> {
    return this.run(actor, async (tx) => {
      const r = (await tx.execute(sql`select claims_per_hour from core.pricing_settings`))
        .rows[0] as Raw | undefined;
      if (!r) throw new Error("core.pricing_settings has no row");
      return r.claims_per_hour as number;
    });
  }

  get(actor: Actor, ref: string): Promise<{ row: ClaimRow; messages: ClaimMessageRow[] } | null> {
    return this.run(actor, async (tx) => {
      const r = (
        await tx.execute(
          sql`select t.id, ${CLAIM_COLUMNS} from core.tickets t join core.orders o on o.id = t.order_id
              where t.ref = ${ref} and t.category <> 'contact' and ${ownOrder(actor)}`,
        )
      ).rows[0] as Raw | undefined;
      if (!r) return null;
      const attachments = await attachmentsOf(tx, ref);
      // T30: `not is_internal` here as well as in the RLS (S4).
      const messages = (
        await tx.execute(
          sql`select m.id, m.author_kind, m.body, m.created_at from core.ticket_messages m
              where m.ticket_id = ${r.id as string}::uuid and not m.is_internal order by m.created_at, m.id`,
        )
      ).rows.map((m) => {
        const x = m as Raw;
        return {
          id: x.id as string,
          author: x.author_kind as "client" | "staff",
          body: x.body as string,
          createdAt: new Date(x.created_at as string),
          attachments: attachments.get(x.id as string) ?? [],
        };
      });
      return { row: claimOut(r), messages };
    });
  }

  reply(
    actor: Actor,
    ref: string,
    body: string,
    files: string[],
    at: Date,
  ): Promise<
    | { outcome: "replied"; message: ClaimMessageRow }
    | { outcome: "resolved" | "archived" | "notFound" }
  > {
    return definer(
      () =>
        this.run(actor, async (tx) => {
          const r = (
            await tx.execute(
              sql`select o_outcome, o_message, o_created_at
                    from core.reply_claim(${ref}, ${body}, ${at.toISOString()}::timestamptz, ${uuids(files)})`,
            )
          ).rows[0] as Raw;
          if (r.o_outcome !== "replied") return { outcome: r.o_outcome as "resolved" | "archived" };
          const attachments = files.length
            ? (await attachmentsOf(tx, ref)).get(r.o_message as string)!
            : [];
          return {
            outcome: "replied" as const,
            message: {
              id: r.o_message as string,
              author: "client" as const,
              body,
              createdAt: new Date(r.o_created_at as string),
              attachments,
            },
          };
        }),
      { outcome: "notFound" as const },
    );
  }

  reopen(
    actor: Actor,
    ref: string,
    at: Date,
  ): Promise<"reopened" | "notClosed" | "archived" | "notFound"> {
    return definer(
      () =>
        this.run(actor, async (tx) => {
          const r = (
            await tx.execute(
              sql`select o_outcome, o_previous_closed_at from core.reopen_claim(${ref}, ${at.toISOString()}::timestamptz)`,
            )
          ).rows[0] as Raw;
          const outcome = r.o_outcome as "reopened" | "notClosed" | "archived";
          // Minor of the review: the reopen is audited with its author, in the same transaction. S3: the closing time it clears is kept in
          // the details (a date only: no message text, no name). The first closing stays in the claim (first_closed_at).
          if (outcome === "reopened")
            await tx.execute(
              sql`insert into gestion.audit_events (actor_id, actor_role, action, entity, entity_id, details)
                  values (${actor.userId}::uuid, ${actor.role}, 'claim.reopened', 'ticket', ${ref},
                          jsonb_build_object('previous_closed_at', ${new Date(r.o_previous_closed_at as string).toISOString()}::text))`,
            );
          return outcome;
        }),
      "notFound" as const,
    );
  }
}
