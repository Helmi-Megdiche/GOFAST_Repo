import { tunisTimeToUtc } from "../order/slots";

/** R304: B2B is a merchant order (COD included), B2C a private customer. */
export type CashSegment = "b2b" | "b2c";
export type CashKind = "freight" | "cod";

export function cashSegmentOf(senderKind: "merchant" | "individual"): CashSegment {
  return senderKind === "merchant" ? "b2b" : "b2c";
}

export type CashEntryAmount = { segment: CashSegment; kind: CashKind; collectedMillimes: number };
export type CashTotals = { total: number; b2b: number; b2c: number; cod: number; freight: number };

/** R705: the session total is computed from its entries, never typed. */
export function cashTotals(entries: readonly CashEntryAmount[]): CashTotals {
  const totals: CashTotals = { total: 0, b2b: 0, b2c: 0, cod: 0, freight: 0 };
  for (const e of entries) {
    totals.total += e.collectedMillimes;
    totals[e.segment] += e.collectedMillimes;
    totals[e.kind] += e.collectedMillimes;
  }
  return totals;
}

export type CeilingState = "ok" | "warn" | "reached";

/** R701: reached at the ceiling (held above 0), warn from `warnPercent` of it. Integers only. */
export function ceilingState(
  heldMillimes: number,
  ceilingMillimes: number,
  warnPercent: number,
): CeilingState {
  if (heldMillimes > 0 && heldMillimes >= ceilingMillimes) return "reached";
  if (heldMillimes > 0 && heldMillimes * 100 >= ceilingMillimes * warnPercent) return "warn";
  return "ok";
}

/** R703: the handover is due the Tunis day after the oldest unremitted collection, at the cutoff hour (Tunis). */
export function handoverDueAt(oldestCollectedAt: number, cutoffHourTunis: number): number {
  return tunisTimeToUtc(oldestCollectedAt, 1, `${String(cutoffHourTunis).padStart(2, "0")}:00`);
}

export function handoverLate(
  oldestCollectedAt: number | null,
  at: number,
  cutoffHourTunis: number,
): boolean {
  return oldestCollectedAt !== null && at >= handoverDueAt(oldestCollectedAt, cutoffHourTunis);
}

export type CashMissionBlock = "cashCeiling" | "cashNotRemitted";

/**
 * R304, R703, D8: why a driver cannot take a mission that collects cash, else null. A late handover wins over the
 * ceiling and no override lifts it. `held` and `ceiling` are those of the mission's segment.
 */
export function cashMissionBlocked(input: {
  toCollectMillimes: number;
  held: number;
  ceiling: number;
  oldestUnremittedAt: number | null;
  at: number;
  cutoffHour: number;
  overrideActive: boolean;
}): CashMissionBlock | null {
  if (input.toCollectMillimes <= 0) return null;
  if (handoverLate(input.oldestUnremittedAt, input.at, input.cutoffHour)) return "cashNotRemitted";
  if (!input.overrideActive && input.held + input.toCollectMillimes > input.ceiling)
    return "cashCeiling";
  return null;
}

/** R705: counted minus expected. */
export function cashGap(expectedMillimes: number, countedMillimes: number): number {
  return countedMillimes - expectedMillimes;
}

export type CashSessionStatus =
  "open" | "declared" | "counted" | "gapPending" | "escalated" | "closed";
export type CashAction = "declare" | "count" | "confirm" | "resolve";
export type CashMoveRefusal =
  | "notOpen"
  | "noCash"
  | "notDeclared"
  | "notCounted"
  | "reasonRequired"
  | "countedBySelf"
  | "notPending";
export type CashMove = { ok: true; to: CashSessionStatus } | { ok: false; reason: CashMoveRefusal };

export type CashMoveContext = {
  /** declare: the session total computed from its entries. */
  totalMillimes?: number;
  /** count and confirm: counted minus expected. */
  gapMillimes?: number;
  /** count, confirm (when disagreeing) and resolve. */
  reason?: string;
  /** confirm: the driver agrees with the count. */
  agree?: boolean;
  /** resolve. */
  decision?: "justified" | "unjustified";
  resolverRole?: "accountant" | "management";
  resolverId?: string;
  /** resolve: who counted the cash (R705, CC2). */
  counterId?: string;
};

const ok = (to: CashSessionStatus): CashMove => ({ ok: true, to });
const refuse = (reason: CashMoveRefusal): CashMove => ({ ok: false, reason });
const filled = (text: string | undefined): boolean => (text ?? "").trim().length > 0;

/** R702, R704, R705, CC2: the cash session state machine. The state is checked first, then the input. */
export function checkCashMove(
  status: CashSessionStatus,
  action: CashAction,
  ctx: CashMoveContext,
): CashMove {
  switch (action) {
    case "declare":
      if (status !== "open") return refuse("notOpen");
      return (ctx.totalMillimes ?? 0) > 0 ? ok("declared") : refuse("noCash");
    case "count":
      if (status !== "declared") return refuse("notDeclared");
      if ((ctx.gapMillimes ?? 0) !== 0 && !filled(ctx.reason)) return refuse("reasonRequired");
      return ok("counted");
    case "confirm":
      if (status !== "counted") return refuse("notCounted");
      if (ctx.agree !== true)
        return filled(ctx.reason) ? ok("gapPending") : refuse("reasonRequired");
      return (ctx.gapMillimes ?? 0) === 0 ? ok("closed") : ok("gapPending");
    case "resolve": {
      const accountantMay = status === "gapPending" && ctx.resolverRole === "accountant";
      const managementMay =
        (status === "gapPending" || status === "escalated") && ctx.resolverRole === "management";
      if (!accountantMay && !managementMay) return refuse("notPending");
      if (ctx.resolverId !== undefined && ctx.resolverId === ctx.counterId)
        return refuse("countedBySelf");
      if (!filled(ctx.reason)) return refuse("reasonRequired");
      if (ctx.decision === "unjustified" && ctx.resolverRole === "accountant")
        return ok("escalated");
      return ok("closed");
    }
  }
}
