import type { components } from "@fastgo/contract";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

export type IndicatorsOut = components["schemas"]["Indicators"];
export type IndicatorFigures = Omit<IndicatorsOut, "month" | "generated_at">;

export interface IndicatorsPort {
  /** `gestion.indicators`: `month` is its first day (`YYYY-MM-DD`), `at` the instant of the receivables and the COD. */
  read(actor: Actor, q: { month: string; at: string }): Promise<IndicatorFigures>;
}

const tunisMonth = (at: Date): string =>
  at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" }).slice(0, 7);

/** GES-04 (DR02): the guard has checked the role and the shape of `month`; this refuses a month that has not started. */
export class IndicatorsService {
  private readonly port: IndicatorsPort;
  private readonly now: () => Date;

  constructor(deps: { port: IndicatorsPort; now?: () => Date }) {
    this.port = deps.port;
    this.now = deps.now ?? (() => new Date());
  }

  async indicators(actor: Actor, month: string): Promise<IndicatorsOut> {
    const now = this.now();
    // Two `YYYY-MM` strings sort as their months do.
    if (month > tunisMonth(now))
      throw new ApiError("VALIDATION_FAILED", [{ name: "month", reason: "future" }]);
    const at = now.toISOString();
    const figures = await this.port.read(actor, { month: `${month}-01`, at });
    return { month, generated_at: at, ...figures };
  }
}
