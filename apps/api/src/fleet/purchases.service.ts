import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { isDay } from "../vehicles/vehicles.service.ts";
import { cleaned, day, decodeCursor, isUuid, pageOf, searchOf } from "./input.ts";
import { fleetRun } from "./run.ts";

type Schemas = components["schemas"];
type Purchase = Schemas["SupplierPurchase"];

/** GES-10: the supplier purchases, and the fleet expenses each covers. */
export class PurchasesService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(
    actor: Actor,
    q: { q?: string; from?: string; to?: string; cursor?: string; limit: number },
  ): Promise<Schemas["SupplierPurchaseList"]> {
    const search = searchOf(q.q);
    const from = day("from", q.from);
    const to = day("to", q.to);
    const after = q.cursor
      ? decodeCursor(q.cursor, [(v) => typeof v === "string" && isDay(v), isUuid])
      : null;
    const body = await fleetRun(this.d.db, actor, async (tx) => {
      const r = await tx.execute(
        sql`select core.supplier_purchase_list(${search}, ${from}::date, ${to}::date, ${after?.[0] ?? null}::date,
              ${after?.[1] ?? null}::uuid, ${q.limit + 1}::integer) as body`,
      );
      return (r.rows[0] as { body: { items: Purchase[]; total_millimes: number; count: number } })
        .body;
    });
    const { page, next_cursor } = pageOf(body.items, q.limit, (p) => [p.bought_on, p.id]);
    return { items: page, next_cursor, total_millimes: body.total_millimes, count: body.count };
  }

  private async one(tx: Tx, id: string): Promise<Purchase> {
    const r = await tx.execute(sql`select core.supplier_purchase(${id}::uuid) as body`);
    const body = (r.rows[0] as { body: Purchase | null }).body;
    if (!body) throw new ApiError("NOT_FOUND");
    return body;
  }

  get(actor: Actor, id: string): Promise<Purchase> {
    return fleetRun(this.d.db, actor, (tx) => this.one(tx, id));
  }

  private save(
    actor: Actor,
    id: string | null,
    body: Schemas["SupplierPurchaseChange"],
  ): Promise<Purchase> {
    const changes = JSON.stringify(cleaned(body, ["supplier", "reference", "note"], ["bought_on"]));
    return fleetRun(
      this.d.db,
      actor,
      async (tx) => {
        const saved = await tx.execute(
          sql`select core.save_supplier_purchase(${id}::uuid, ${changes}::jsonb, ${this.now().toISOString()}::timestamptz) as id`,
        );
        return this.one(tx, (saved.rows[0] as { id: string }).id);
      },
      { date: "bought_on", expenses: id === null ? "expense_ids" : "add_expense_ids" },
    );
  }

  create(actor: Actor, body: Schemas["SupplierPurchaseCreate"]): Promise<Purchase> {
    return this.save(actor, null, body);
  }

  update(actor: Actor, id: string, body: Schemas["SupplierPurchaseChange"]): Promise<Purchase> {
    return this.save(actor, id, body);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await fleetRun(this.d.db, actor, async (tx) => {
      await tx.execute(
        sql`select core.remove_supplier_purchase(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }
}
