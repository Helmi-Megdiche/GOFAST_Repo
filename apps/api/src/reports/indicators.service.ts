import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

export type IndicatorsOut = components["schemas"]["Indicators"];
export type IndicatorFigures = Omit<IndicatorsOut, "month" | "generated_at">;
export type BreakdownOut = components["schemas"]["IndicatorsBreakdown"];
export type BreakdownFigures = Omit<BreakdownOut, "month" | "generated_at">;

export interface IndicatorsPort {
  /** `gestion.indicators`: `month` is its first day (`YYYY-MM-DD`), `at` the instant of the receivables and the COD. */
  read(actor: Actor, q: { month: string; at: string }): Promise<IndicatorFigures>;
  /** `gestion.indicators_breakdown` (0161): `at` is the instant up to which a promise has passed. */
  breakdown(actor: Actor, q: { month: string; at: string }): Promise<BreakdownFigures>;
}

/** The `YYYY-MM` of `at` in Tunis. */
export const tunisMonth = (at: Date): string =>
  at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" }).slice(0, 7);

/** GES-04 (DR02): the guard has checked the role and the shape of `month`; this refuses a month that has not started. */
export class IndicatorsService {
  private readonly port: IndicatorsPort;
  private readonly now: () => Date;

  constructor(deps: { port: IndicatorsPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  indicators(actor: Actor, month: string): Promise<IndicatorsOut> {
    return this.month(month, (q) => this.port.read(actor, q));
  }

  /** QB1 (GES-08): the same month rule, by delivery zone and by offer. */
  breakdown(actor: Actor, month: string): Promise<BreakdownOut> {
    return this.month(month, (q) => this.port.breakdown(actor, q));
  }

  private async month<T>(
    month: string,
    read: (q: { month: string; at: string }) => Promise<T>,
  ): Promise<T & { month: string; generated_at: string }> {
    const now = this.now();
    // Two `YYYY-MM` strings sort as their months do.
    if (month > tunisMonth(now))
      throw new ApiError("VALIDATION_FAILED", [{ name: "month", reason: "future" }]);
    const at = now.toISOString();
    const figures = await read({ month: `${month}-01`, at });
    return { month, generated_at: at, ...figures };
  }
}
