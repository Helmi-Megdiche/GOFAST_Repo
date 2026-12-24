import type { components } from "@fastgo/contract";
import { MAINTENANCE_SOON_DAYS, MAINTENANCE_SOON_KM, toLatinDigits } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { pgCode, pgHint } from "../db/retry.ts";
import { UUID } from "../http/cursor.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { bad, check } from "../me/me.service.ts";
import { definerErrorOf } from "../orders/orders.repo.ts";
import { PROVISIONAL } from "../provisional.ts";

type Schemas = components["schemas"];
type Vehicle = Schemas["Vehicle"];

type Row = Omit<Vehicle, "papers"> & {
  insurance: Vehicle["papers"]["insurance"];
  inspection: Vehicle["papers"]["inspection"];
  /** The order of the list, the key of the cursor. */
  due: string;
};

/** GES-07: the mileage and the next maintenance of a vehicle (`core.vehicle_fleet_facts`). */
type Facts = Pick<Vehicle, "mileage_km" | "mileage_on" | "next_maintenance"> & {
  vehicle_id: string;
};

const toVehicle = (r: Row, f: Facts): Vehicle => ({
  id: r.id,
  name: r.name,
  kind: r.kind,
  plate: r.plate,
  in_service: r.in_service,
  driver: r.driver,
  insurance_until: r.insurance_until,
  inspection_until: r.inspection_until,
  papers: { insurance: r.insurance, inspection: r.inspection },
  renewals: r.renewals,
  mileage_km: f.mileage_km,
  mileage_on: f.mileage_on,
  next_maintenance: f.next_maintenance,
});

const invalid = (name: string) => new ApiError("VALIDATION_FAILED", [{ name, reason: "invalid" }]);

/** `YYYY-MM-DD` of a day the calendar has (the database has no year 0000). */
export const isDay = (s: string): boolean =>
  /^\d{4}-\d{2}-\d{2}$/.test(s) &&
  !s.startsWith("0000") &&
  new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;

/** The list's cursor: `[due, id]` of the last row. */
function cursorOf(cursor: string): [string, string] {
  try {
    const [due, id, ...rest] = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as [
      unknown,
      unknown,
    ];
    if (
      rest.length === 0 &&
      typeof due === "string" &&
      isDay(due) &&
      typeof id === "string" &&
      UUID.test(id)
    )
      return [due, id];
  } catch {
    // not our cursor: refused below
  }
  throw invalid("cursor");
}

/** As the plate is stored: trimmed, single spaces, capitals, Latin digits. Letters, digits, spaces and dashes, 2 to 20 letters and digits. */
function plateOf(raw: string): string {
  const plate = toLatinDigits(raw).trim().replace(/\s+/g, " ").toUpperCase();
  const count = plate.replace(/[ -]/g, "").length;
  if (!/^[\p{L}\p{Nd} -]+$/u.test(plate) || count < 2 || count > 20) throw invalid("plate");
  return plate;
}

function nameOf(raw: string): string {
  check(bad("name", raw, true));
  const name = raw.trim();
  if (/[\p{Cc}\p{Cs}]/u.test(name)) throw invalid("name");
  return name;
}

/** The fields sent, as they are stored: what `core.save_vehicle` reads. */
function changesOf(body: Schemas["VehicleChange"]): Schemas["VehicleChange"] {
  const out = { ...body };
  if (typeof out.name === "string") out.name = nameOf(out.name);
  if (out.plate !== undefined) out.plate = plateOf(out.plate);
  for (const k of ["insurance_until", "inspection_until"] as const) {
    const day = out[k];
    if (typeof day === "string" && !isDay(day)) throw invalid(k);
  }
  return out;
}

/** The refusals of `core.save_vehicle` as the contract's errors. */
function refusalOf(error: unknown): ApiError | undefined {
  const code = pgCode(error);
  const hint = pgHint(error);
  if (code === "22023" && hint === "plateTaken")
    return new ApiError("RULE_REFUSED", [{ name: "plate", reason: hint }]);
  if (code === "22023" && hint === "driverNotFound")
    return new ApiError("RULE_REFUSED", [{ name: "driver_id", reason: hint }]);
  if (code === "55000" && (hint === "driverHasVehicle" || hint === "outOfService"))
    return new ApiError("STATE_CONFLICT", [{ name: "driver_id", reason: hint }]);
  return definerErrorOf(error);
}

/**
 * GES-03 (R302, DR19, screen A27): the vehicles and their papers. The database answers through the definers of 0142, which read the
 * staff member's stored role and write the audit log; the app login has no right on the table.
 */
export class VehiclesService {
  private readonly now: () => Date;
  constructor(private readonly d: { db: Db; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(
    actor: Actor,
    q: { inService?: boolean; cursor?: string; limit: number },
  ): Promise<Schemas["VehicleList"]> {
    const after = q.cursor ? cursorOf(q.cursor) : null;
    const { rows, page, items, total, due } = await this.run(actor, async (tx) => {
      const rows = await this.rows(tx, { inService: q.inService, after, limit: q.limit + 1 });
      const page = rows.slice(0, q.limit);
      return {
        rows,
        page,
        items: await this.withFacts(tx, page),
        total: (
          await tx.execute(
            sql`select core.vehicle_renewals_total(${PROVISIONAL.paperRenewalDays}::integer, ${this.now().toISOString()}::timestamptz) as n`,
          )
        ).rows[0] as { n: number },
        due: (
          await tx.execute(
            sql`select core.maintenance_due_total(${this.now().toISOString()}::timestamptz, ${MAINTENANCE_SOON_DAYS}::integer,
                  ${MAINTENANCE_SOON_KM}::integer) as n`,
          )
        ).rows[0] as { n: number },
      };
    });
    const last = page[page.length - 1];
    return {
      renewals_total: total.n,
      maintenance_total: due.n,
      items,
      next_cursor:
        rows.length > q.limit && last
          ? Buffer.from(JSON.stringify([last.due, last.id]), "utf8").toString("base64url")
          : null,
    };
  }

  get(actor: Actor, id: string): Promise<Vehicle> {
    return this.run(actor, (tx) => this.one(tx, id));
  }

  create(actor: Actor, body: Schemas["VehicleCreate"]): Promise<Vehicle> {
    return this.save(actor, null, body);
  }

  update(actor: Actor, id: string, body: Schemas["VehicleChange"]): Promise<Vehicle> {
    return this.save(actor, id, body);
  }

  private async save(
    actor: Actor,
    id: string | null,
    body: Schemas["VehicleChange"],
  ): Promise<Vehicle> {
    const changes = JSON.stringify(changesOf(body));
    return this.run(actor, async (tx) => {
      const saved = (
        await tx.execute(
          sql`select core.save_vehicle(${id}::uuid, ${changes}::jsonb, ${this.now().toISOString()}::timestamptz) as id`,
        )
      ).rows[0] as { id: string };
      return this.one(tx, saved.id);
    });
  }

  private async rows(
    tx: Tx,
    q: { id?: string; inService?: boolean; after?: [string, string] | null; limit: number },
  ): Promise<Row[]> {
    const r = await tx.execute(
      sql`select * from core.vehicle_rows(${q.id ?? null}::uuid, null, ${q.inService ?? null}::boolean, ${q.after?.[0] ?? null}::date,
        ${q.after?.[1] ?? null}::uuid, ${q.limit}::integer, ${this.now().toISOString()}::timestamptz,
        ${PROVISIONAL.paperRenewalDays}::integer)`,
    );
    return r.rows as Row[];
  }

  private async withFacts(tx: Tx, rows: Row[]): Promise<Vehicle[]> {
    if (rows.length === 0) return [];
    const ids = sql.join(
      rows.map((r) => sql`${r.id}`),
      sql`, `,
    );
    const r = await tx.execute(
      sql`select * from core.vehicle_fleet_facts(array[${ids}]::uuid[], ${this.now().toISOString()}::timestamptz,
            ${MAINTENANCE_SOON_DAYS}::integer, ${MAINTENANCE_SOON_KM}::integer)`,
    );
    const facts = new Map((r.rows as Facts[]).map((f) => [f.vehicle_id, f]));
    return rows.map((row) => toVehicle(row, facts.get(row.id)!));
  }

  private async one(tx: Tx, id: string): Promise<Vehicle> {
    const row = (await this.rows(tx, { id, limit: 1 }))[0];
    if (!row) throw new ApiError("NOT_FOUND");
    return (await this.withFacts(tx, [row]))[0]!;
  }

  private async run<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.d.db.withActor(actor, work);
    } catch (error) {
      throw refusalOf(error) ?? error;
    }
  }
}
