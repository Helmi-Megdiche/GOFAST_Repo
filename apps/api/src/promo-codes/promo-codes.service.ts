import type { components } from "@fastgo/contract";
import { normalizePromoCode } from "@fastgo/domain";
import { ApiError, type FieldError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";

// CMD-10, R204 (XA2, provisional): the promo codes. Operations or admin prepares a code; management approves it, never its author; it can be
// stopped for good. This class refuses what the input alone decides (RV-22); the taken code, the author, the state and the audit log are the
// definers' of migration 0131.

export type PromoCodeOut = components["schemas"]["PromoCode"];
export type PromoCodeCreateIn = components["schemas"]["PromoCodeCreate"];
export type PromoCodePageOut = components["schemas"]["PromoCodePage"];
/** A code as the database gives it: the state is computed here, with the clock of the app. */
export type PromoCodeRow = Omit<PromoCodeOut, "state"> & {
  status: "draft" | "approved" | "stopped";
};

export interface PromoCodesPort {
  /** `"badCursor"` when the cursor is not one this port gave. */
  list(
    actor: Actor,
    q: { cursor?: string; limit: number },
  ): Promise<{ items: PromoCodeRow[]; next_cursor: string | null } | "badCursor">;
  create(actor: Actor, at: Date, body: PromoCodeCreateIn): Promise<PromoCodeRow>;
  approve(actor: Actor, at: Date, id: string): Promise<PromoCodeRow>;
  stop(actor: Actor, at: Date, id: string): Promise<PromoCodeRow>;
}

/** The calendar day in Tunis, `YYYY-MM-DD`. */
const tunisDay = (at: Date): string => at.toLocaleDateString("en-CA", { timeZone: "Africa/Tunis" });

/** The 400s: a code of the wrong shape once normalised, or an amount JS cannot hold. */
export function refusalsOf(body: PromoCodeCreateIn): FieldError[] {
  const found: FieldError[] = [];
  if (normalizePromoCode(body.code) === null) found.push({ name: "code", reason: "invalid" });
  const money =
    body.kind === "percent"
      ? (["max_discount_millimes", body.max_discount_millimes] as const)
      : (["amount_millimes", body.amount_millimes] as const);
  if (!Number.isSafeInteger(money[1])) found.push({ name: money[0], reason: "invalid" });
  return found;
}

/** The 422s of the days (Africa/Tunis, both included) and the limits. */
export function rulesOf(body: PromoCodeCreateIn, today: string): FieldError[] {
  const found: FieldError[] = [];
  if (body.starts_on < today) found.push({ name: "starts_on", reason: "pastDate" });
  if (body.ends_on < today) found.push({ name: "ends_on", reason: "pastDate" });
  else if (body.ends_on < body.starts_on) found.push({ name: "ends_on", reason: "invalid" });
  if (body.max_uses_per_customer > body.max_uses)
    found.push({ name: "max_uses_per_customer", reason: "invalid" });
  return found;
}

/** `ended` wins over `usedUp`; a draft past its end is still a draft. */
export function stateOf(row: PromoCodeRow, today: string): PromoCodeOut["state"] {
  if (row.status !== "approved") return row.status;
  if (today > row.ends_on) return "ended";
  if (row.uses >= row.max_uses) return "usedUp";
  return today < row.starts_on ? "scheduled" : "active";
}

export class PromoCodesService {
  private readonly now: () => Date;
  constructor(private readonly d: { port: PromoCodesPort; now?: () => Date }) {
    this.now = d.now ?? (() => new Date());
  }

  private out(row: PromoCodeRow, at: Date): PromoCodeOut {
    const rest: Omit<PromoCodeRow, "status"> & { status?: string } = { ...row };
    delete rest.status;
    return { ...rest, state: stateOf(row, tunisDay(at)) };
  }

  async list(actor: Actor, q: { cursor?: string; limit: number }): Promise<PromoCodePageOut> {
    const at = this.now();
    const page = await this.d.port.list(actor, q);
    if (page === "badCursor")
      throw new ApiError("VALIDATION_FAILED", [{ name: "cursor", reason: "invalid" }]);
    return { items: page.items.map((r) => this.out(r, at)), next_cursor: page.next_cursor };
  }

  async create(actor: Actor, body: PromoCodeCreateIn): Promise<PromoCodeOut> {
    const malformed = refusalsOf(body);
    if (malformed.length > 0) throw new ApiError("VALIDATION_FAILED", malformed);
    const at = this.now();
    // RV-22: before the database, which cannot read a date such as year 0000. The definer keeps the same checks.
    const refused = rulesOf(body, tunisDay(at));
    if (refused.length > 0) throw new ApiError("RULE_REFUSED", refused);
    const code = normalizePromoCode(body.code)!;
    return this.out(await this.d.port.create(actor, at, { ...body, code }), at);
  }

  async approve(actor: Actor, id: string): Promise<PromoCodeOut> {
    const at = this.now();
    return this.out(await this.d.port.approve(actor, at, id), at);
  }

  async stop(actor: Actor, id: string): Promise<PromoCodeOut> {
    const at = this.now();
    return this.out(await this.d.port.stop(actor, at, id), at);
  }
}
