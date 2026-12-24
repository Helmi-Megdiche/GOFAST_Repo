import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import { first, invalid, iso, roundErrorOf, stopOf, type StopRow } from "./rounds.ts";

// GES-09 (XA8, A07): the rounds that come back. The rules are the definers' of 0144; this file checks the input and shapes the answers.

type Schemas = components["schemas"];
export type RecurringRoundWrite = Schemas["RecurringRoundWrite"];
export type RecurringRoundUpdate = Schemas["RecurringRoundUpdate"];
type DueRow = Omit<Schemas["DueRecurringRound"], "stops"> & { stops: StopRow[] };

const uuids = (ids: string[]) => `{${ids.join(",")}}`;

/** RV-22: what the database cannot take, and a merchant sent twice, are a 400 before any lock or write. */
function checkWrite(body: RecurringRoundWrite): void {
  if (body.name.includes("\u0000") || body.name.trim() === "") throw invalid("name");
  const seen = new Set<string>();
  body.company_ids.forEach((id, n) => {
    if (seen.has(id.toLowerCase())) throw invalid(`company_ids.${n}`, "duplicate");
    seen.add(id.toLowerCase());
  });
}

export class RecurringRoundsService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private async run<T>(actor: Actor, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.d.db.withActor(actor, fn);
    } catch (error) {
      throw roundErrorOf(error) ?? error;
    }
  }

  private rows(tx: Tx, id: string | null): Promise<Schemas["RecurringRound"][]> {
    return first(
      tx,
      sql`select core.recurring_read(${id}::uuid, ${this.now().toISOString()}::timestamptz) as r`,
    );
  }

  private async one(tx: Tx, id: string): Promise<Schemas["RecurringRound"]> {
    const found = (await this.rows(tx, id))[0];
    if (!found) throw new ApiError("NOT_FOUND");
    return found;
  }

  list(actor: Actor): Promise<Schemas["RecurringRoundList"]> {
    return this.run(actor, async (tx) => ({ items: await this.rows(tx, null) }));
  }

  merchants(actor: Actor): Promise<Schemas["RecurringRoundMerchantList"]> {
    return this.run(actor, async (tx) => ({
      items: await first<Schemas["RecurringRoundMerchant"][]>(
        tx,
        sql`select core.recurring_merchants() as r`,
      ),
    }));
  }

  due(actor: Actor, day?: string): Promise<Schemas["DueRecurringRoundList"]> {
    if (day !== undefined && !isStorableTimestamp(`${day}T00:00:00Z`)) throw invalid("day");
    return this.run(actor, async (tx) => {
      const r = await first<{ day: string; items: DueRow[] }>(
        tx,
        sql`select core.recurring_due_read(${day ?? null}::date, ${this.now().toISOString()}::timestamptz, ${PROVISIONAL.roundStops}::integer) as r`,
      );
      return {
        day: r.day,
        items: r.items.map((i) => ({
          ...i,
          start_at: iso(i.start_at),
          stops: i.stops.map(stopOf),
        })),
      };
    });
  }

  create(actor: Actor, body: RecurringRoundWrite): Promise<Schemas["RecurringRound"]> {
    checkWrite(body);
    return this.run(actor, async (tx) => {
      const id = await first<string>(
        tx,
        sql`select core.recurring_create(${body.name}, ${`{${body.weekdays.join(",")}}`}::smallint[], ${body.start_time}::time, ${uuids(body.company_ids)}::uuid[], ${this.now().toISOString()}::timestamptz) as r`,
      );
      return this.one(tx, id);
    });
  }

  update(actor: Actor, id: string, body: RecurringRoundUpdate): Promise<Schemas["RecurringRound"]> {
    checkWrite(body);
    if (!Number.isSafeInteger(body.revision)) throw invalid("revision");
    return this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.recurring_update(${id}::uuid, ${body.name}, ${`{${body.weekdays.join(",")}}`}::smallint[], ${body.start_time}::time, ${uuids(body.company_ids)}::uuid[], ${body.revision}::bigint)`,
      );
      return this.one(tx, id);
    });
  }

  async stop(actor: Actor, id: string): Promise<void> {
    await this.run(actor, async (tx) => {
      await tx.execute(
        sql`select core.recurring_stop(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }
}
