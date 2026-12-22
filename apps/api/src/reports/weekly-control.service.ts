import type { components } from "@fastgo/contract";
import { dayNumber } from "../http/day.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

export type WeeklyControlOut = components["schemas"]["WeeklyControl"];
export type WeeklyControlCheckOut = components["schemas"]["WeeklyControlCheck"];
export type WeeklyControlFigures = Omit<WeeklyControlOut, "generated_at">;

export interface WeeklyControlPort {
  /** `gestion.weekly_control`: `week` is its Monday (`YYYY-MM-DD`), `at` the instant that says which weeks are over. */
  read(actor: Actor, q: { week: string; at: string }): Promise<WeeklyControlFigures>;
  /** `gestion.check_week`: the mark of the week, made now or earlier. */
  check(actor: Actor, q: { week: string; at: string }): Promise<WeeklyControlCheckOut>;
}

const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

const refuseWeek = (reason: string) =>
  new ApiError("VALIDATION_FAILED", [{ name: "week", reason }]);

/**
 * R706, T46 (management only, checked by the guard and again by the definers). RV-22: the week is checked here, before the database. The clock
 * is read once per call (RV-08).
 */
export class WeeklyControlService {
  private readonly port: WeeklyControlPort;
  private readonly now: () => Date;

  constructor(deps: { port: WeeklyControlPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  async week(actor: Actor, week: string): Promise<WeeklyControlOut> {
    const now = this.now();
    this.startedMonday(week, tunisDay(now));
    const at = now.toISOString();
    const figures = await this.port.read(actor, { week, at });
    return { generated_at: at, ...figures };
  }

  async check(actor: Actor, week: string): Promise<WeeklyControlCheckOut> {
    const now = this.now();
    const today = tunisDay(now);
    const monday = this.startedMonday(week, today);
    // A week is over from the next Monday, 00:00 in Tunis.
    if (dayNumber(today)! < monday + 7)
      throw new ApiError("RULE_REFUSED", [{ name: "week", reason: "running" }]);
    return this.port.check(actor, { week, at: now.toISOString() });
  }

  /** The day number of `week`, a real Monday that has started. */
  private startedMonday(week: string, today: string): number {
    const day = dayNumber(week);
    if (day === null) throw refuseWeek("invalid");
    if (new Date(day * 86_400_000).getUTCDay() !== 1) throw refuseWeek("notMonday");
    // Two `YYYY-MM-DD` strings sort as their days do.
    if (week > today) throw refuseWeek("future");
    return day;
  }
}
