import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { isDay } from "../vehicles/vehicles.service.ts";
import { cleaned, day, decodeCursor, isUuid, pageOf } from "./input.ts";
import { fleetRun } from "./run.ts";

type Schemas = components["schemas"];
type Expense = Schemas["FleetExpense"];

/** GES-07 (DR19, DR31): the expenses of the fleet. Their receipts are documents of the library. */
export class ExpensesService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(
    actor: Actor,
    q: {
      vehicleId?: string;
      category?: string;
      from?: string;
      to?: string;
      receipt?: string;
      purchase?: string;
      cursor?: string;
      limit: number;
    },
  ): Promise<Schemas["FleetExpenseList"]> {
    const from = day("from", q.from);
    const to = day("to", q.to);
    const after = q.cursor
      ? decodeCursor(q.cursor, [(v) => typeof v === "string" && isDay(v), isUuid])
      : null;
    const body = await fleetRun(this.d.db, actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.fleet_expense_list(${q.vehicleId ?? null}::uuid, ${q.category ?? null}, ${from}::date, ${to}::date,
              ${q.receipt === "missing"}::boolean, ${after?.[0] ?? null}::date, ${after?.[1] ?? null}::uuid,
              ${q.limit + 1}::integer, ${q.purchase === "missing"}::boolean) as body`,
      );
      return (r.rows[0] as { body: { items: Expense[]; total_millimes: number; count: number } })
        .body;
    });
    const { page, next_cursor } = pageOf(body.items, q.limit, (e) => [e.spent_on, e.id]);
    return { items: page, next_cursor, total_millimes: body.total_millimes, count: body.count };
  }

  private async one(tx: Tx, id: string): Promise<Expense> {
    const r = await tx.execute(sql`select core.fleet_expense(${id}::uuid) as body`);
    const body = (r.rows[0] as { body: Expense | null }).body;
    if (!body) throw new ApiError("NOT_FOUND");
    return body;
  }

  get(actor: Actor, id: string): Promise<Expense> {
    return fleetRun(this.d.db, actor, (tx) => this.one(tx, id));
  }

  private save(
    actor: Actor,
    id: string | null,
    body: Schemas["FleetExpenseChange"],
  ): Promise<Expense> {
    const changes = JSON.stringify(cleaned(body, ["supplier", "note"], ["spent_on"]));
    return fleetRun(
      this.d.db,
      actor,
      async (tx) => {
        const saved = await tx.execute(
          sql`select core.save_fleet_expense(${id}::uuid, ${changes}::jsonb, ${this.now().toISOString()}::timestamptz) as id`,
        );
        return this.one(tx, (saved.rows[0] as { id: string }).id);
      },
      { km: "mileage_km", date: "spent_on" },
    );
  }

  create(actor: Actor, body: Schemas["FleetExpenseCreate"]): Promise<Expense> {
    return this.save(actor, null, body);
  }

  update(actor: Actor, id: string, body: Schemas["FleetExpenseChange"]): Promise<Expense> {
    return this.save(actor, id, body);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await fleetRun(this.d.db, actor, async (tx) => {
      await tx.execute(
        sql`select core.remove_fleet_expense(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }
}
