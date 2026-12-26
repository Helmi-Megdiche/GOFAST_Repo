import type { components } from "@fastgo/contract";
import { isStorableTimestamp } from "@fastgo/domain";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/index.ts";
import { first, invalid, roundErrorOf } from "../dispatch/rounds.ts";
import type { Actor } from "../http/session.ts";
import { driverRefusal } from "./registration.service.ts";
import { PROVISIONAL } from "../provisional.ts";

type Schemas = components["schemas"];

/**
 * LIV-11: what a driver did and what they have ahead. The rules and the rights are the definers' of 0154, which read the stored role; this
 * file checks the input and gives the API's clock (RV-08). No amount: the driver pay rule is open (XA12).
 */
export class DriverActivityService {
  constructor(
    private readonly db: Db,
    private readonly now: () => Date = () => new Date(),
  ) {}

  history(actor: Actor, month?: string): Promise<Schemas["DriverHistory"]> {
    return this.run(actor, async (tx) => {
      const r = await first<Schemas["DriverHistory"] | null>(
        tx,
        sql`select core.driver_history(${month ? `${month}-01` : null}::date, ${this.at()}::timestamptz) as r`,
      );
      if (!r) throw invalid("month", "outOfRange");
      return r;
    });
  }

  historyDay(actor: Actor, day: string): Promise<Schemas["DriverHistoryDay"]> {
    if (!isStorableTimestamp(`${day}T00:00:00Z`)) return Promise.reject(invalid("day"));
    return this.run(actor, async (tx) => {
      const r = await first<Schemas["DriverHistoryDay"] | null>(
        tx,
        sql`select core.driver_history_day(${day}::date, ${this.at()}::timestamptz) as r`,
      );
      if (!r) throw invalid("day", "outOfRange");
      return r;
    });
  }

  planning(actor: Actor): Promise<Schemas["DriverPlanning"]> {
    return this.run(actor, (tx) => this.own(tx, this.at()));
  }

  /** ZC8 (GES-03, AL20): the signed-in driver's vehicle and papers. */
  vehicle(actor: Actor): Promise<Schemas["DriverOwnVehicle"]> {
    return this.run(actor, (tx) =>
      first(
        tx,
        sql`select core.own_vehicle_papers(${this.at()}::timestamptz, ${PROVISIONAL.paperRenewalDays}::integer) as r`,
      ),
    );
  }

  setUnavailableDays(actor: Actor, days: string[]): Promise<Schemas["DriverPlanning"]> {
    // RV-22: a day the calendar does not have is a 400 before any lock.
    const bad = days.findIndex((d) => !isStorableTimestamp(`${d}T00:00:00Z`));
    if (bad >= 0) return Promise.reject(invalid(`days.${bad}`));
    return this.run(actor, async (tx) => {
      // One clock for the write and the answer, so midnight cannot fall between them.
      const at = this.at();
      await tx.execute(
        sql`select core.set_unavailable_days(${`{${days.join(",")}}`}::date[], ${at}::timestamptz, ${PROVISIONAL.planningDays}::integer)`,
      );
      return this.own(tx, at);
    });
  }

  staffPlanning(actor: Actor, id: string): Promise<Schemas["DriverPlanningForStaff"]> {
    return this.run(actor, (tx) => this.ofDriver(tx, id, this.at()));
  }

  setWeeklyHours(
    actor: Actor,
    id: string,
    shifts: Schemas["WeeklyShift"][],
  ): Promise<Schemas["DriverPlanningForStaff"]> {
    const seen = new Set<number>();
    for (const [n, s] of shifts.entries()) {
      if (seen.has(s.weekday)) return Promise.reject(invalid(`shifts.${n}.weekday`, "duplicate"));
      seen.add(s.weekday);
      // HH:MM, so the text compares as the time does.
      if (s.end_time <= s.start_time) return Promise.reject(invalid(`shifts.${n}.end_time`));
      if (new Set(s.zone_ids.map((z) => z.toLowerCase())).size !== s.zone_ids.length)
        return Promise.reject(invalid(`shifts.${n}.zone_ids`, "duplicate"));
    }
    return this.run(actor, async (tx) => {
      const at = this.at();
      await tx.execute(
        sql`select core.set_driver_shifts(${id}::uuid, ${JSON.stringify(shifts)}::jsonb, ${at}::timestamptz)`,
      );
      return this.ofDriver(tx, id, at);
    });
  }

  private own(tx: Tx, at: string): Promise<Schemas["DriverPlanning"]> {
    return first(
      tx,
      sql`select core.own_planning(${at}::timestamptz, ${PROVISIONAL.planningDays}::integer) as r`,
    );
  }

  private ofDriver(tx: Tx, id: string, at: string): Promise<Schemas["DriverPlanningForStaff"]> {
    return first(
      tx,
      sql`select core.driver_planning(${id}::uuid, ${at}::timestamptz, ${PROVISIONAL.planningDays}::integer) as r`,
    );
  }

  private at(): string {
    return this.now().toISOString();
  }

  private async run<T>(actor: Actor, work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.db.withActor(actor, work);
    } catch (error) {
      throw driverRefusal(error) ?? roundErrorOf(error) ?? error;
    }
  }
}
