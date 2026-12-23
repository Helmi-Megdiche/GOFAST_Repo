import { CASH_HANDOVER_DAY_OFFSET } from "../order/constants";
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

/** R304, D8 (PROVISIONAL: plan #234, approved by Helmi 15 Dec 2026; admin-editable later): the handover is due the Tunis day after the oldest unremitted collection, at the cutoff hour (Tunis). */
export function handoverDueAt(oldestCollectedAt: number, cutoffHourTunis: number): number {
  return tunisTimeToUtc(
    oldestCollectedAt,
    CASH_HANDOVER_DAY_OFFSET,
    `${String(cutoffHourTunis).padStart(2, "0")}:00`,
  );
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
 * R304, D8: why a driver cannot take a mission that collects cash, else null. A late handover wins over the
 * ceiling and no override lifts it. `held` and `ceiling` are those of the mission's segment.
 * `oldestUnremittedAt` is the oldest collection of the driver's `open` or `declared` sessions only: a `counted`,
 * `gapPending`, `escalated` or `closed` session never blocks, its cash is already in the till. The caller filters.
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
export type CashMoveRefusal =
  | "notOpen"
  | "noCash"
  | "notDeclared"
  | "notCounted"
  | "reasonRequired"
  | "countedBySelf"
  | "notPending"
  | "awaitingDriver"
  | "driverAnswered";
export type CashMove = { ok: true; to: CashSessionStatus } | { ok: false; reason: CashMoveRefusal };

/** One input per action, each with the fields its step needs (no optional field the rules would read as 0 or "no one"). */
export type CashMoveInput =
  | {
      action: "declare";
      /** The session total computed from its entries. */
      totalMillimes: number;
    }
  | {
      action: "count";
      /** Counted minus expected. */
      gapMillimes: number;
      reason?: string;
    }
  | {
      action: "confirm";
      /** Counted minus expected. */
      gapMillimes: number;
      /** The driver agrees with the count. */
      agree: boolean;
      reason?: string;
      /** The session was settled without the driver and they have not answered yet: their answer is still kept. */
      lateAnswerAllowed: boolean;
    }
  | {
      action: "resolve";
      decision: "justified" | "unjustified";
      resolverRole: "accountant" | "management";
      resolverId: string;
      /** Who counted the cash (R705, CC2). */
      counterId: string;
      reason?: string;
      /** Settle a counted gap the driver never answered. */
      withoutDriver: boolean;
      /** Counted minus expected. */
      gapMillimes: number;
      /** Until when the driver may answer (epoch ms); null when no answer is awaited. */
      answerDueAt: number | null;
      /** Now (epoch ms). */
      at: number;
    };
export type CashAction = CashMoveInput["action"];

const ok = (to: CashSessionStatus): CashMove => ({ ok: true, to });
const refuse = (reason: CashMoveRefusal): CashMove => ({ ok: false, reason });
const filled = (text: string | undefined): boolean => (text ?? "").trim().length > 0;
/** The types require these fields; a caller that bypasses them gets the safe answer, never a pass. */
const hasGap = (gap: unknown): gap is number => typeof gap === "number" && Number.isInteger(gap);

const isTime = (value: unknown): value is number => Number.isFinite(value);

/** Why this resolver may not settle a session in this state, or null. A missing fact never settles. */
function pendingRefusal(
  status: CashSessionStatus,
  input: Extract<CashMoveInput, { action: "resolve" }>,
): CashMoveRefusal | null {
  const { resolverRole } = input;
  const settles = resolverRole === "accountant" || resolverRole === "management";
  if (!settles) return "notPending";
  if (input.withoutDriver !== true) {
    if (status === "gapPending") return null;
    return status === "escalated" && resolverRole === "management" ? null : "notPending";
  }
  if (status === "gapPending") return "driverAnswered";
  if (status !== "counted" || !hasGap(input.gapMillimes) || input.gapMillimes === 0)
    return "notPending";
  const due = input.answerDueAt;
  return isTime(due) && isTime(input.at) && input.at >= due ? null : "awaitingDriver";
}

/**
 * R702, R704, R705, CC2: the cash session state machine. The state is checked first, then the input. It fails closed:
 * a missing gap counts as a gap, a missing resolver or counter id is `countedBySelf`, a missing decision is refused.
 */
export function checkCashMove(status: CashSessionStatus, input: CashMoveInput): CashMove {
  switch (input.action) {
    case "declare":
      if (status !== "open") return refuse("notOpen");
      return (input.totalMillimes ?? 0) > 0 ? ok("declared") : refuse("noCash");
    case "count":
      if (status !== "declared") return refuse("notDeclared");
      if ((!hasGap(input.gapMillimes) || input.gapMillimes !== 0) && !filled(input.reason))
        return refuse("reasonRequired");
      return ok("counted");
    case "confirm":
      // A late answer (the gap was settled without the driver) is kept and moves nothing.
      if (input.lateAnswerAllowed === true && (status === "escalated" || status === "closed"))
        return input.agree === true || filled(input.reason) ? ok(status) : refuse("reasonRequired");
      if (status !== "counted") return refuse("notCounted");
      if (input.agree !== true)
        return filled(input.reason) ? ok("gapPending") : refuse("reasonRequired");
      return hasGap(input.gapMillimes) && input.gapMillimes === 0 ? ok("closed") : ok("gapPending");
    case "resolve": {
      const refusal = pendingRefusal(status, input);
      if (refusal) return refuse(refusal);
      // R705, CC2: without both ids nobody can prove the resolver did not count, so refuse.
      if (
        !filled(input.resolverId) ||
        !filled(input.counterId) ||
        input.resolverId === input.counterId
      )
        return refuse("countedBySelf");
      // The API validates `decision` first (400, the contract's enum) and the type requires it; a caller that bypasses both gets
      // `notPending`, never a close.
      if (input.decision !== "justified" && input.decision !== "unjustified")
        return refuse("notPending");
      if (!filled(input.reason)) return refuse("reasonRequired");
      if (input.decision === "unjustified" && input.resolverRole === "accountant")
        return ok("escalated");
      return ok("closed");
    }
  }
}
