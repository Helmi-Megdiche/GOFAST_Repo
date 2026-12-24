import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Keys } from "../auth/crypto.ts";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint, type DeadlockRetryOp } from "../db/retry.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { assignInTx, dispatchErrorOf } from "./dispatch.repo.ts";
import { assignDecision } from "./dispatch.service.ts";

// BO-15 (XA7, A07): the ordered rounds. The rules of a stop and of a write are the definers' of 0138 and 0146; this file checks the input, gives the
// stops of a round one by one through the single assignment, and shapes the contract's answers.

type Schemas = components["schemas"];
type StopState = Schemas["RoundStopState"];
export type RoundWrite = Schemas["RoundWrite"];
export type RoundUpdate = Schemas["RoundUpdate"];
export type RoundAssignment = Schemas["RoundAssignmentCreate"];

export type StopRow = Omit<Schemas["RoundStop"], "window" | "ended_at"> & {
  window: { start_at: string; end_at: string } | null;
  ended_at: string | null;
};
type RoundRow = Omit<Schemas["Round"], "status" | "stops"> & { stops: StopRow[] };
type Locked = {
  revision: number;
  over: boolean;
  early: boolean;
  stops: {
    n: number;
    stop_id: string;
    order_id: string;
    state: StopState;
    driver_id: string | null;
  }[];
};

export const iso = (v: string): string => new Date(v).toISOString();
export const first = async <T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T> =>
  ((await tx.execute(query)).rows[0] as { r: T }).r;
const conflict = (name: string, reason: string) =>
  new ApiError("STATE_CONFLICT", [{ name, reason }]);
export const invalid = (name: string, reason = "invalid") =>
  new ApiError("VALIDATION_FAILED", [{ name, reason }]);

/** DR409 and DR422 of 0138 (`field:reason` in the hint); else what a dispatch definer raises. */
export function roundErrorOf(error: unknown): ApiError | undefined {
  const code = pgCode(error);
  if (code === "DR409" || code === "DR422") {
    const [name, reason] = pgHint(error)!.split(":") as [string, string];
    return new ApiError(code === "DR409" ? "STATE_CONFLICT" : "RULE_REFUSED", [{ name, reason }]);
  }
  return dispatchErrorOf(error);
}

/** A refusal of one stop names it, by its place in the round; `notADriver` stays on the driver. */
function atStop(error: unknown, n: number): unknown {
  const known = error instanceof ApiError ? error : dispatchErrorOf(error);
  const field = known?.fields[0];
  if (!known || !field || field.reason === "notADriver") return error;
  return new ApiError(known.code, [{ name: `stops.${n}`, reason: field.reason }]);
}

/** RV-22: what the database cannot take is a 400 before any lock or write. */
function checkWrite(body: RoundWrite): void {
  if (body.name.includes("\u0000") || body.name.trim() === "") throw invalid("name");
  if (!isStorableTimestamp(body.start_at)) throw invalid("start_at");
  const seen = new Set<string>();
  body.stops.forEach((s, n) => {
    const key = `${s.order_id.toLowerCase()} ${s.leg}`;
    if (seen.has(key)) throw invalid(`stops.${n}`, "duplicate");
    seen.add(key);
  });
}

/** `unassigned`, `planned`, `inProgress`, `done`: worked out from the stops, never stored. */
export function statusOf(hasDriver: boolean, states: StopState[]): Schemas["RoundStatus"] {
  if (!hasDriver) return "unassigned";
  if (!states.some((s) => s === "waiting" || s === "accepted" || s === "arrived")) return "done";
  return states.some((s) => s === "arrived" || s === "done" || s === "failed")
    ? "inProgress"
    : "planned";
}

/** A stop as the database gives it, with its times in UTC. */
export const stopOf = (s: StopRow): Schemas["RoundStop"] => ({
  ...s,
  window: s.window && { start_at: iso(s.window.start_at), end_at: iso(s.window.end_at) },
  ended_at: s.ended_at && iso(s.ended_at),
});

function roundOf(r: RoundRow): Schemas["Round"] {
  return {
    id: r.id,
    name: r.name,
    start_at: iso(r.start_at),
    status: statusOf(
      r.driver !== null,
      r.stops.map((s) => s.state),
    ),
    driver: r.driver,
    revision: r.revision,
    recurring_round_id: r.recurring_round_id,
    editable: r.editable,
    stops: r.stops.map(stopOf),
  };
}

function summaryOf(r: RoundRow): Schemas["RoundSummary"] {
  const round = roundOf(r);
  const count = (state: StopState) => round.stops.filter((s) => s.state === state).length;
  return {
    id: round.id,
    name: round.name,
    start_at: round.start_at,
    status: round.status,
    driver: round.driver,
    recurring_round_id: round.recurring_round_id,
    stop_count: round.stops.length - count("gone"),
    done_count: count("done"),
    waiting_count: count("waiting"),
  };
}

export class RoundsService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; keys: Keys; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private async run<T>(
    actor: Actor,
    fn: (tx: Tx) => Promise<T>,
    retry?: DeadlockRetryOp,
  ): Promise<T> {
    try {
      return await this.d.db.withActor(actor, fn, retry);
    } catch (error) {
      throw roundErrorOf(error) ?? error;
    }
  }

  private async rows(tx: Tx, id: string | null, day: string | null, at: Date) {
    return first<{ day: string; items: RoundRow[] }>(
      tx,
      sql`select core.round_read(${id}::uuid, ${day}::date, ${at.toISOString()}::timestamptz) as r`,
    );
  }

  private async one(tx: Tx, id: string, at: Date): Promise<Schemas["Round"]> {
    const found = (await this.rows(tx, id, null, at)).items[0];
    if (!found) throw new ApiError("NOT_FOUND");
    return roundOf(found);
  }

  list(actor: Actor, day?: string): Promise<Schemas["RoundList"]> {
    if (day !== undefined && !isStorableTimestamp(`${day}T00:00:00Z`)) throw invalid("day");
    return this.run(actor, async (tx) => {
      const r = await this.rows(tx, null, day ?? null, this.now());
      return { day: r.day, items: r.items.map(summaryOf) };
    });
  }

  get(actor: Actor, id: string): Promise<Schemas["Round"]> {
    return this.run(actor, (tx) => this.one(tx, id, this.now()));
  }

  create(actor: Actor, body: RoundWrite): Promise<Schemas["Round"]> {
    checkWrite(body);
    const at = this.now();
    return this.run(
      actor,
      async (tx) => {
        const id = await first<string>(
          tx,
          sql`select core.round_create(${body.name}, ${body.start_at}::timestamptz, ${JSON.stringify(body.stops)}::jsonb, ${at.toISOString()}::timestamptz, ${PROVISIONAL.roundDaysAhead}::integer, ${body.recurring_round_id ?? null}::uuid) as r`,
        );
        return this.one(tx, id, at);
      },
      "createRound",
    );
  }

  update(actor: Actor, id: string, body: RoundUpdate): Promise<Schemas["Round"]> {
    checkWrite(body);
    if (!Number.isSafeInteger(body.revision)) throw invalid("revision");
    const at = this.now();
    return this.run(
      actor,
      async (tx) => {
        await tx.execute(
          sql`select core.round_update(${id}::uuid, ${body.name}, ${body.start_at}::timestamptz, ${JSON.stringify(body.stops)}::jsonb, ${body.revision}::bigint, ${at.toISOString()}::timestamptz, ${PROVISIONAL.roundDaysAhead}::integer)`,
        );
        return this.one(tx, id, at);
      },
      "updateRound",
    );
  }

  async cancel(actor: Actor, id: string): Promise<void> {
    await this.run(
      actor,
      async (tx) => {
        await tx.execute(
          sql`select core.round_cancel(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
        );
      },
      "cancelRound",
    );
  }

  drivers(actor: Actor, id: string): Promise<Schemas["RoundDriverList"]> {
    return this.run(actor, async (tx) => ({
      items: await first<Schemas["RoundDriver"][]>(
        tx,
        sql`select core.round_drivers(${id}::uuid, ${this.now().toISOString()}::timestamptz) as r`,
      ),
    }));
  }

  /** Every `waiting` stop to this driver in one transaction, in the order of the round: all or nothing. */
  assign(actor: Actor, id: string, body: RoundAssignment): Promise<Schemas["Round"]> {
    if (!Number.isSafeInteger(body.revision)) throw invalid("revision");
    return this.run(
      actor,
      async (tx) => {
        // one reading of the clock for every stop (R406)
        const at = this.now();
        const locked = await first<Locked>(
          tx,
          sql`select core.round_assign_lock(${id}::uuid, ${at.toISOString()}::timestamptz) as r`,
        );
        if (locked.over) throw conflict("round", "roundOver");
        if (locked.revision !== body.revision) throw conflict("round", "roundChanged");
        // PROVISIONAL (B3): a delivery leaves when it is given and its offline code lasts 12 h, so a round is given on its own day only
        if (locked.early) throw conflict("round", "tooEarly");
        const other = locked.stops.some(
          (s) =>
            (s.state === "accepted" || s.state === "arrived") && s.driver_id !== body.driver_id,
        );
        if (other) throw conflict("round", "otherDriver");
        const waiting = locked.stops.filter((s) => s.state === "waiting");
        if (waiting.length === 0) throw conflict("round", "nothingToGive");
        const links: { stop_id: string; mission_id: string }[] = [];
        for (const stop of waiting) {
          try {
            const made = await assignInTx(tx, this.d.keys, {
              orderId: stop.order_id,
              driverId: body.driver_id,
              decide: assignDecision("phone", null),
              at,
            });
            links.push({ stop_id: stop.stop_id, mission_id: made.mission_id });
          } catch (error) {
            throw atStop(error, stop.n);
          }
        }
        await tx.execute(
          sql`select core.round_given(${id}::uuid, ${body.driver_id}::uuid, ${JSON.stringify(links)}::jsonb)`,
        );
        return this.one(tx, id, at);
      },
      "assignRound",
    );
  }
}
