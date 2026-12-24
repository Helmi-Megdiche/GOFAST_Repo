import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { cleaned, decodeCursor, invalid, isUuid, pageOf, searchOf } from "./input.ts";
import { fleetRun } from "./run.ts";

type Schemas = components["schemas"];
type Equipment = Schemas["Equipment"];

type Query = {
  id?: string;
  condition?: string;
  driverId?: string;
  vehicleId?: string;
  q?: string | null;
  after?: unknown[] | null;
  limit: number;
};

/** GES-07 (DR19): the equipment and who holds it. Its history is the audit log. */
export class EquipmentService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private async rows(tx: Tx, q: Query): Promise<Equipment[]> {
    const r = await tx.execute(
      sql`select * from core.equipment_rows(${q.id ?? null}::uuid, ${q.condition ?? null}, ${q.driverId ?? null}::uuid,
            ${q.vehicleId ?? null}::uuid, ${q.q ?? null}, ${q.after?.[0] ?? null}, ${q.after?.[1] ?? null}::uuid, ${q.limit}::integer)`,
    );
    return r.rows as Equipment[];
  }

  async list(
    actor: Actor,
    q: {
      condition?: string;
      driverId?: string;
      vehicleId?: string;
      q?: string;
      cursor?: string;
      limit: number;
    },
  ): Promise<Schemas["EquipmentList"]> {
    const after = q.cursor
      ? decodeCursor(q.cursor, [(v) => typeof v === "string" && !v.includes("\u0000"), isUuid])
      : null;
    const rows = await fleetRun(this.d.db, actor, (tx) =>
      this.rows(tx, { ...q, q: searchOf(q.q), after, limit: q.limit + 1 }),
    );
    const { page, next_cursor } = pageOf(rows, q.limit, (r) => [r.name, r.id]);
    return { items: page, next_cursor };
  }

  private save(
    actor: Actor,
    id: string | null,
    body: Schemas["EquipmentChange"],
  ): Promise<Equipment> {
    if (body.driver_id && body.vehicle_id) throw invalid("vehicle_id");
    const changes = JSON.stringify(cleaned(body, ["name", "reference", "note"]));
    return fleetRun(this.d.db, actor, async (tx) => {
      const saved = await tx.execute(
        sql`select core.save_equipment(${id}::uuid, ${changes}::jsonb, ${this.now().toISOString()}::timestamptz) as id`,
      );
      const row = (await this.rows(tx, { id: (saved.rows[0] as { id: string }).id, limit: 1 }))[0];
      if (!row) throw new ApiError("NOT_FOUND");
      return row;
    });
  }

  create(actor: Actor, body: Schemas["EquipmentCreate"]): Promise<Equipment> {
    return this.save(actor, null, body);
  }

  update(actor: Actor, id: string, body: Schemas["EquipmentChange"]): Promise<Equipment> {
    return this.save(actor, id, body);
  }
}
