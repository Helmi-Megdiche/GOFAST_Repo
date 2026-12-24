import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { UUID } from "../http/cursor.ts";
import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";

type Schemas = components["schemas"];
type StaffFile = Schemas["StaffFile"];
type Leave = Schemas["StaffLeave"];
type Shift = Schemas["StaffShift"];

/** A period of the shifts and the hours, both ends counted (also the longest leave). */
const MAX_PERIOD_DAYS = 366;

const invalid = (name: string, reason = "invalid") =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);

/** RV-22: no text of the database holds a NUL, and a name or a job holds no control character. */
function textOf(name: string, raw: string, forbidden = /[\p{Cc}\p{Cs}]/u): string {
  const text = raw.trim();
  if (text === "") throw invalid(name, "minLength");
  if (forbidden.test(text)) throw invalid(name);
  return text;
}
const nameOf = (raw: string) => textOf("full_name", raw.replace(/\s+/g, " "));
const jobOf = (raw: string | null | undefined) => (raw == null ? null : textOf("job", raw));
/** A note keeps its line breaks and tabs. */
const noteOf = (raw: string | null | undefined) =>
  raw == null ? null : textOf("note", raw, /(?![\t\n\r])\p{Cc}|\p{Cs}/u);
/** The text searched for: only spaces is no filter. */
function searchOf(q: string | undefined): string | null {
  if (q?.includes("\u0000")) throw invalid("q");
  return q?.trim() || null;
}

/** A real day the database can store (it has no year 0000). */
function dayOf(name: string, day: string): number {
  const n = day.startsWith("0000") ? null : dayNumber(day);
  if (n === null) throw invalid(name);
  return n;
}

function periodOf(from: string, to: string): void {
  const first = dayOf("from", from);
  const last = dayOf("to", to);
  if (last < first || last - first >= MAX_PERIOD_DAYS) throw invalid("to");
}

/** A whole minute, as UTC: the database refuses an offset that the contract's date-time allows. */
function minuteOf(name: string, value: string): string {
  const ms = isStorableTimestamp(value) ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms) || !/\d\d:\d\d:00(\.0+)?([Zz]|[+-])/.test(value)) throw invalid(name);
  const utc = new Date(ms).toISOString();
  if (!/^\d{4}-/.test(utc) || utc.startsWith("0000")) throw invalid(name);
  return utc;
}

/** The sort keys as the API writes them: a tidied name, a day, a UTC instant with milliseconds. */
const isNameKey = (key: string): boolean =>
  key !== "" &&
  [...key].length <= 120 &&
  key === key.replace(/\s+/g, " ").trim() &&
  !/[\p{Cc}\p{Cs}]/u.test(key);
const isDayKey = (key: string): boolean => !key.startsWith("0000") && dayNumber(key) !== null;
const isInstantKey = (key: string): boolean => {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(key) || key.startsWith("0000")) return false;
  const ms = Date.parse(key);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === key;
};

/** A list's cursor: the sort key and the id of the last row. */
const cursorAfter = (key: string, id: string) =>
  Buffer.from(JSON.stringify([key, id]), "utf8").toString("base64url");

function cursorOf(cursor: string | undefined, isKey: (key: string) => boolean) {
  if (cursor === undefined) return null;
  try {
    const [key, id, ...rest] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [
      unknown,
      unknown,
    ];
    // only the exact text the API writes: the same pair written another way is refused
    if (rest.length === 0 && typeof key === "string" && typeof id === "string" && UUID.test(id))
      if (id === id.toLowerCase() && isKey(key) && cursorAfter(key, id) === cursor)
        return { key, id };
  } catch {
    // not our cursor: refused below
  }
  throw invalid("cursor");
}

function pageOf<T extends { id: string }>(rows: T[], limit: number, key: (row: T) => string) {
  const items = rows.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    next_cursor: rows.length > limit && last ? cursorAfter(key(last), last.id) : null,
  };
}

/**
 * The definers' refusals as the contract's errors: their hint is `field:reason`, their code says the answer. A refusal with no such hint
 * keeps the usual reading, and a fault of the database stays a 500.
 */
function refusalOf(error: unknown): ApiError | undefined {
  const code = pgCode(error);
  const [name, reason] = (pgHint(error) ?? "").split(":");
  if (name && reason) {
    const fields = [{ name, reason }];
    if (code === "22007") return new ApiError("VALIDATION_FAILED", fields);
    if (code === "22023") return new ApiError("RULE_REFUSED", fields);
    if (code === "55000") return new ApiError("STATE_CONFLICT", fields);
  }
  return definerErrorOf(error);
}

/**
 * GES-06 (DR36, screen A26): HR files, leave and clocking. The database answers through the definers of 0153, which read the staff
 * member's stored role (RV-19) and write the audit log; the app login has no right on the tables. Nothing here is logged: names, jobs and
 * notes are personal data.
 */
export class StaffFilesService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private at(): string {
    return this.now().toISOString();
  }

  // ---- the files

  async list(
    actor: Actor,
    q: { q?: string; present?: boolean; cursor?: string; limit: number },
  ): Promise<Schemas["StaffFileList"]> {
    const text = searchOf(q.q);
    const after = cursorOf(q.cursor, isNameKey);
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from gestion.staff_file_rows(null, ${text}::text, ${q.present ?? null}::boolean, ${after?.key ?? null}::text,
              ${after?.id ?? null}::uuid, ${q.limit + 1}::integer, ${this.at()}::timestamptz)`,
      );
      const requested = await tx.execute(sql`select gestion.staff_leaves_requested() as n`);
      return {
        ...pageOf(r.rows as StaffFile[], q.limit, (f) => f.full_name),
        leaves_requested: (requested.rows[0] as { n: number }).n,
      };
    });
  }

  get(actor: Actor, id: string): Promise<StaffFile> {
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from gestion.read_staff_file(${id}::uuid, ${this.at()}::timestamptz)`,
      );
      return r.rows[0] as StaffFile;
    });
  }

  create(actor: Actor, body: Schemas["StaffFileCreate"]): Promise<StaffFile> {
    dayOf("hired_on", body.hired_on);
    return this.save(actor, null, {
      full_name: nameOf(body.full_name),
      account_id: body.account_id ?? null,
      job: jobOf(body.job),
      status: body.status,
      hired_on: body.hired_on,
    });
  }

  update(actor: Actor, id: string, body: Schemas["StaffFileChange"]): Promise<StaffFile> {
    const changes = { ...body };
    if (changes.full_name !== undefined) changes.full_name = nameOf(changes.full_name);
    if (changes.job !== undefined) changes.job = jobOf(changes.job);
    if (changes.hired_on !== undefined) dayOf("hired_on", changes.hired_on);
    if (changes.left_on != null) dayOf("left_on", changes.left_on);
    return this.save(actor, id, changes);
  }

  private save(actor: Actor, id: string | null, changes: object): Promise<StaffFile> {
    return this.run(actor, async (tx) => {
      const saved = await tx.execute(
        sql`select gestion.save_staff_file(${id}::uuid, ${JSON.stringify(changes)}::jsonb, ${this.at()}::timestamptz) as id`,
      );
      const r = await tx.execute(
        sql`select * from gestion.staff_file_rows(${(saved.rows[0] as { id: string }).id}::uuid, null, null, null, null, 1,
              ${this.at()}::timestamptz)`,
      );
      return r.rows[0] as StaffFile;
    });
  }

  async accounts(actor: Actor, q: string): Promise<Schemas["StaffFileAccountList"]> {
    const text = searchOf(q);
    return this.run(actor, async (tx) => {
      const r = await tx.execute(sql`select * from gestion.staff_file_accounts(${text}::text)`);
      return { items: r.rows as Schemas["StaffFileAccount"][] };
    });
  }

  // ---- leave

  async leaves(
    actor: Actor,
    q: { staffFileId?: string; statuses?: string[]; cursor?: string; limit: number },
  ): Promise<Schemas["StaffLeaveList"]> {
    const after = cursorOf(q.cursor, isDayKey);
    const statuses = q.statuses?.length
      ? sql`array[${sql.join(
          q.statuses.map((s) => sql`${s}`),
          sql`, `,
        )}]::text[]`
      : sql`null::text[]`;
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from gestion.staff_leave_rows(null, ${q.staffFileId ?? null}::uuid, ${statuses}, ${after?.key ?? null}::date,
              ${after?.id ?? null}::uuid, ${q.limit + 1}::integer)`,
      );
      return pageOf(r.rows as Leave[], q.limit, (l) => l.first_day);
    });
  }

  addLeave(actor: Actor, body: Schemas["StaffLeaveCreate"]): Promise<Leave> {
    const first = dayOf("first_day", body.first_day);
    const last = dayOf("last_day", body.last_day);
    if (last < first || last - first >= MAX_PERIOD_DAYS) throw invalid("last_day");
    const note = noteOf(body.note);
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select gestion.add_staff_leave(${body.staff_file_id}::uuid, ${body.kind}::text, ${body.first_day}::date,
              ${body.last_day}::date, ${note}::text, ${this.at()}::timestamptz) as id`,
      );
      return this.leave(tx, (r.rows[0] as { id: string }).id);
    });
  }

  decideLeave(actor: Actor, id: string, body: Schemas["StaffLeaveChange"]): Promise<Leave> {
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select gestion.decide_staff_leave(${id}::uuid, ${body.status}::text, ${this.at()}::timestamptz)`,
      );
      return this.leave(tx, id);
    });
  }

  private async leave(tx: Tx, id: string): Promise<Leave> {
    const r = await tx.execute(
      sql`select * from gestion.staff_leave_rows(${id}::uuid, null, null, null, null, 1)`,
    );
    return r.rows[0] as Leave;
  }

  // ---- clocking

  async shifts(
    actor: Actor,
    q: {
      from: string;
      to: string;
      staffFileId?: string;
      open?: boolean;
      cursor?: string;
      limit: number;
    },
  ): Promise<Schemas["StaffShiftList"]> {
    periodOf(q.from, q.to);
    const after = cursorOf(q.cursor, isInstantKey);
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from gestion.staff_shift_rows(null, ${q.from}::date, ${q.to}::date, ${q.staffFileId ?? null}::uuid,
              ${after?.key ?? null}::timestamptz, ${after?.id ?? null}::uuid, ${q.limit + 1}::integer,
              ${q.open ?? null}::boolean)`,
      );
      return pageOf(r.rows as Shift[], q.limit, (s) => s.started_at);
    });
  }

  addShift(actor: Actor, body: Schemas["StaffShiftCreate"]): Promise<Shift> {
    const start = minuteOf("started_at", body.started_at);
    const end = body.ended_at == null ? null : minuteOf("ended_at", body.ended_at);
    // 400 before the database's 422 (the contract's order)
    if (end !== null && end <= start) throw invalid("ended_at");
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select gestion.add_staff_shift(${body.staff_file_id}::uuid, ${start}::timestamptz, ${end}::timestamptz,
              ${this.at()}::timestamptz) as id`,
      );
      return this.shift(tx, (r.rows[0] as { id: string }).id);
    });
  }

  endShift(actor: Actor, id: string, body: Schemas["StaffShiftChange"]): Promise<Shift> {
    const end = minuteOf("ended_at", body.ended_at);
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select gestion.end_staff_shift(${id}::uuid, ${end}::timestamptz, ${this.at()}::timestamptz)`,
      );
      return this.shift(tx, id);
    });
  }

  removeShift(actor: Actor, id: string): Promise<void> {
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select gestion.remove_staff_shift(${id}::uuid, ${this.at()}::timestamptz)`,
      );
    });
  }

  private async shift(tx: Tx, id: string): Promise<Shift> {
    const r = await tx.execute(
      sql`select * from gestion.staff_shift_rows(${id}::uuid, null, null, null, null, null, 1, null)`,
    );
    return r.rows[0] as Shift;
  }

  async hours(actor: Actor, from: string, to: string): Promise<Schemas["StaffHours"]> {
    periodOf(from, to);
    return this.run(actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from gestion.staff_hours(${from}::date, ${to}::date)`,
      );
      return { items: r.rows as Schemas["StaffHoursRow"][] };
    });
  }

  private async run<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.d.db.withActor(actor, work);
    } catch (error) {
      throw refusalOf(error) ?? error;
    }
  }
}
