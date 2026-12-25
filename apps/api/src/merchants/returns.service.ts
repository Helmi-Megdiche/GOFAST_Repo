import type { components } from "@fastgo/contract";
import type { Actor } from "../http/session.ts";
import { checkPeriod } from "../reports/period.ts";

// PRO-09: the returns of the merchant's company. Every definition is in `gestion.returns_analysis` (0178), which reads the company from the
// session.

export type ReturnsAnalysisOut = components["schemas"]["ReturnsAnalysis"];
export type ReturnsFigures = Omit<ReturnsAnalysisOut, "from" | "to" | "generated_at">;

export interface ReturnsAnalysisPort {
  /** The days are Tunis days, both included; nothing after `at` counts. */
  analysis(actor: Actor, q: { from: string; to: string; at: Date }): Promise<ReturnsFigures>;
}

export class ReturnsAnalysisService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: ReturnsAnalysisPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async get(actor: Actor, { from, to }: { from: string; to: string }): Promise<ReturnsAnalysisOut> {
    checkPeriod({ from, to });
    const at = this.now();
    const figures = await this.d.port.analysis(actor, { from, to, at });
    return { from, to, generated_at: at.toISOString(), ...figures };
  }
}
