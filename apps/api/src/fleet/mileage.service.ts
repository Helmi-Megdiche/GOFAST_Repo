import type { components } from "@fastgo/contract";
import { sql } from "drizzle-orm";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { isDay } from "../vehicles/vehicles.service.ts";
import { cleaned, decodeCursor, isInt, isUuid, pageOf } from "./input.ts";
import { fleetRun } from "./run.ts";

type Schemas = components["schemas"];
type Reading = Schemas["MileageReading"];

/** GES-07 (DR19): the readings of the odometer, read from their three sources; the typed ones are written here. */
export class MileageService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(
    actor: Actor,
    vehicleId: string,
    q: { cursor?: string; limit: number },
  ): Promise<Schemas["MileageReadingList"]> {
    const after = q.cursor
      ? decodeCursor(q.cursor, [
          (v) => typeof v === "string" && isDay(v),
          isInt,
          (v) => v === "typed" || v === "expense" || v === "maintenance",
          isUuid,
        ])
      : null;
    const rows = await fleetRun(this.d.db, actor, async (tx) => {
      const r = await tx.execute(
        sql`select * from core.mileage_list(${vehicleId}::uuid, ${after?.[0] ?? null}::date, ${after?.[1] ?? null}::integer,
              ${after?.[2] ?? null}, ${after?.[3] ?? null}::uuid, ${q.limit + 1}::integer)`,
      );
      return r.rows as Reading[];
    });
    const { page, next_cursor } = pageOf(rows, q.limit, (r) => [r.read_on, r.km, r.source, r.id]);
    return { items: page, next_cursor };
  }

  async add(
    actor: Actor,
    vehicleId: string,
    body: Schemas["MileageReadingCreate"],
  ): Promise<Reading> {
    const { read_on, km } = cleaned(body, [], ["read_on"]);
    const id = await fleetRun(
      this.d.db,
      actor,
      async (tx) => {
        const r = await tx.execute(
          sql`select core.add_mileage(${vehicleId}::uuid, ${read_on}::date, ${km}::integer, ${this.now().toISOString()}::timestamptz) as id`,
        );
        return (r.rows[0] as { id: string }).id;
      },
      { km: "km", date: "read_on" },
    );
    return { id, source: "typed", km, read_on, can_remove: true };
  }

  async remove(actor: Actor, vehicleId: string, id: string): Promise<void> {
    await fleetRun(this.d.db, actor, async (tx) => {
      await tx.execute(
        sql`select core.remove_mileage(${vehicleId}::uuid, ${id}::uuid, ${this.now().toISOString()}::timestamptz)`,
      );
    });
  }
}
