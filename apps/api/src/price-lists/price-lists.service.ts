import type { components } from "@fastgo/contract";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// ADM2 (GES-01, BO-13, R206, DR14, DR15, DR17, CC4): the price grids. Operations or admin prepares a whole grid, general or for one merchant
// contract; management approves it, never its author. This class refuses what the input alone decides (RV-22); the state, the contract, the day,
// the zones, the author and the audit log are the definers' of migration 0083.

export type PriceListOut = components["schemas"]["PriceList"];
export type PriceListCreateIn = components["schemas"]["PriceListCreate"];
export type PriceListPageOut = components["schemas"]["PriceListPage"];
export type PriceListStatusOut = components["schemas"]["PriceListStatus"];

export type PriceListQuery = {
  status?: PriceListStatusOut[];
  scope?: "general" | "contract";
  contractId?: string;
  inForce?: boolean;
  cursor?: string;
  limit: number;
};

export interface PriceListsPort {
  /** `"badCursor"` when the cursor is not one this port gave. `at` decides `in_force`. */
  list(actor: Actor, at: Date, q: PriceListQuery): Promise<PriceListPageOut | "badCursor">;
  create(actor: Actor, at: Date, body: PriceListCreateIn): Promise<PriceListOut>;
  approve(actor: Actor, at: Date, id: string): Promise<PriceListOut>;
}

/** The 400s of a new grid: two lines for one service and zone, or an amount that is not a whole number of millimes JS can hold. */
export function refusalsOf(body: Pick<PriceListCreateIn, "prices" | "fees">): FieldError[] {
  const found: FieldError[] = [];
  const money = (v: unknown, name: string) => {
    if (v !== null && v !== undefined && !(Number.isSafeInteger(v) && (v as number) >= 0))
      found.push({ name, reason: "invalid" });
  };
  const seen = new Set<string>();
  body.prices.forEach((line, i) => {
    const key = `${line.service}/${line.zone_id?.toLowerCase() ?? ""}`;
    if (seen.has(key)) found.push({ name: `prices.${i}`, reason: "duplicate" });
    seen.add(key);
    money(line.base_millimes, `prices.${i}.base_millimes`);
    money(line.packaging_millimes, `prices.${i}.packaging_millimes`);
  });
  money(body.fees?.distance_millimes, "fees.distance_millimes");
  money(body.fees?.weight_per_kg_millimes, "fees.weight_per_kg_millimes");
  money(body.fees?.fragile_millimes, "fees.fragile_millimes");
  return found;
}

/** The calendar day in Tunis, `YYYY-MM-DD`. */
const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

export class PriceListsService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: PriceListsPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  async list(actor: Actor, q: PriceListQuery): Promise<PriceListPageOut> {
    const page = await this.d.port.list(actor, this.now(), q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return page;
  }

  async create(actor: Actor, body: PriceListCreateIn): Promise<PriceListOut> {
    const refused = refusalsOf(body);
    if (refused.length > 0) throw new ApiError("VALIDATION_FAILED", refused);
    const at = this.now();
    // RV-22: before the database, which cannot read a date such as year 0000. The definer keeps the same check.
    if (body.effective_on < tunisDay(at))
      throw new ApiError("RULE_REFUSED", [{ name: "effective_on", reason: "pastDate" }]);
    return this.d.port.create(actor, at, body);
  }

  approve(actor: Actor, id: string): Promise<PriceListOut> {
    return this.d.port.approve(actor, this.now(), id);
  }
}
