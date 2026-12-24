import type { components } from "@fastgo/contract";
import { MAINTENANCE_SOON_DAYS, MAINTENANCE_SOON_KM } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { cleaned, decodeCursor, isInt, isUuid, pageOf } from "./input.ts";
import { fleetRun } from "./run.ts";

type Schemas = components["schemas"];
type Maintenance = Schemas["Maintenance"];
type Row = Maintenance & { grp: number; k1: number; k2: number };

const toMaintenance = ({ grp: _g, k1: _k1, k2: _k2, ...item }: Row): Maintenance => item;

/** GES-07 (DR19): the maintenance of the vehicles, planned and done. */
export class MaintenanceService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private async rows(
    tx: Tx,
    q: { id?: string; vehicleId?: string; state?: string; after?: unknown[] | null; limit: number },
  ): Promise<Row[]> {
    const r = await tx.execute(
      sql`select * from core.maintenance_rows(${q.id ?? null}::uuid, ${q.vehicleId ?? null}::uuid, ${q.state ?? null},
            ${q.after?.[0] ?? null}::integer, ${q.after?.[1] ?? null}::integer, ${q.after?.[2] ?? null}::integer,
            ${q.after?.[3] ?? null}::uuid, ${q.limit}::integer, ${this.now().toISOString()}::timestamptz,
            ${MAINTENANCE_SOON_DAYS}::integer, ${MAINTENANCE_SOON_KM}::integer)`,
    );
    return r.rows as Row[];
  }

  async list(
    actor: Actor,
    q: { vehicleId?: string; state?: string; cursor?: string; limit: number },
  ): Promise<Schemas["MaintenanceList"]> {
    const after = q.cursor ? decodeCursor(q.cursor, [isInt, isInt, isInt, isUuid]) : null;
    const rows = await fleetRun(this.d.db, actor, (tx) =>
      this.rows(tx, { ...q, after, limit: q.limit + 1 }),
    );
    const { page, next_cursor } = pageOf(rows, q.limit, (r) => [r.grp, r.k1, r.k2, r.id]);
    return { items: page.map(toMaintenance), next_cursor };
  }

  private save(
    actor: Actor,
    id: string | null,
    body: Schemas["MaintenanceChange"],
  ): Promise<Maintenance> {
    const changes = JSON.stringify(cleaned(body, ["work", "note"], ["due_on", "done_on"]));
    return fleetRun(
      this.d.db,
      actor,
      async (tx) => {
        const saved = await tx.execute(
          sql`select core.save_maintenance(${id}::uuid, ${changes}::jsonb, ${this.now().toISOString()}::timestamptz) as id`,
        );
        const row = (
          await this.rows(tx, { id: (saved.rows[0] as { id: string }).id, limit: 1 })
        )[0];
        if (!row) throw new ApiError("NOT_FOUND");
        return toMaintenance(row);
      },
      { km: "done_km", date: "done_on" },
    );
  }

  create(actor: Actor, body: Schemas["MaintenanceCreate"]): Promise<Maintenance> {
    return this.save(actor, null, body);
  }

  update(actor: Actor, id: string, body: Schemas["MaintenanceChange"]): Promise<Maintenance> {
    return this.save(actor, id, body);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    await fleetRun(this.d.db, actor, async (tx) => {
      await tx.execute(
        sql`select core.remove_maintenance(${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }
}
