import { describe, expect, it } from "vitest";
import {
  CASH_CEILING_B2B_MILLIMES,
  CASH_CEILING_B2C_MILLIMES,
  CASH_HANDOVER_CUTOFF_HOUR_TUNIS,
  CASH_HANDOVER_DAY_OFFSET,
  CASH_WARN_PERCENT,
} from "../order/constants";
import {
  cashGap,
  cashMissionBlocked,
  cashSegmentOf,
  cashTotals,
  ceilingState,
  checkCashMove,
  type CashSessionStatus,
  handoverDueAt,
  handoverLate,
  type CashMoveInput,
} from "./cash";

const at = (iso: string) => Date.parse(iso);

describe("R304 D8 cash constants", () => {
  it("R304 the B2C ceiling is 500 DT, the warning is at 80 %, the handover cutoff is 18 h", () => {
    expect(CASH_CEILING_B2C_MILLIMES).toBe(500_000);
    expect(CASH_CEILING_B2B_MILLIMES).toBe(1_000_000);
    expect(CASH_WARN_PERCENT).toBe(80);
    expect(CASH_HANDOVER_CUTOFF_HOUR_TUNIS).toBe(18);
    expect(CASH_HANDOVER_DAY_OFFSET).toBe(1);
  });
});

describe("FIN-06 cashSegmentOf and cashTotals", () => {
  it("R304 a merchant is b2b, an individual is b2c", () => {
    expect(cashSegmentOf("merchant")).toBe("b2b");
    expect(cashSegmentOf("individual")).toBe("b2c");
  });

  it("R705 the totals are computed from the entries, empty is all zero", () => {
    expect(cashTotals([])).toEqual({ total: 0, b2b: 0, b2c: 0, cod: 0, freight: 0 });
    expect(
      cashTotals([
        { segment: "b2b", kind: "cod", collectedMillimes: 400_000 },
        { segment: "b2b", kind: "freight", collectedMillimes: 22_000 },
        { segment: "b2c", kind: "freight", collectedMillimes: 15_500 },
      ]),
    ).toEqual({ total: 437_500, b2b: 422_000, b2c: 15_500, cod: 400_000, freight: 37_500 });
  });
});

describe("R701 ceilingState", () => {
  const ceiling = 500_000;
  it("R701 held 0 is ok, even with a ceiling of 0", () => {
    expect(ceilingState(0, ceiling, 80)).toBe("ok");
    expect(ceilingState(0, 0, 80)).toBe("ok");
  });
  it("R701 one millime under the warn threshold is ok, exactly at it is warn", () => {
    expect(ceilingState(399_999, ceiling, 80)).toBe("ok");
    expect(ceilingState(400_000, ceiling, 80)).toBe("warn");
  });
  it("R701 one under the ceiling is warn, exactly at the ceiling is reached", () => {
    expect(ceilingState(499_999, ceiling, 80)).toBe("warn");
    expect(ceilingState(500_000, ceiling, 80)).toBe("reached");
    expect(ceilingState(600_000, ceiling, 80)).toBe("reached");
  });
  it("R701 uses integers only: 4 of 5 millimes is exactly 80 %", () => {
    expect(ceilingState(4, 5, 80)).toBe("warn");
    expect(ceilingState(3, 5, 80)).toBe("ok");
  });
});

describe("R304 handoverDueAt and handoverLate", () => {
  it("R304 a collection at 10:00 Tunis is due the next day at 18:00 Tunis (17:00Z in winter)", () => {
    expect(handoverDueAt(at("2026-12-10T09:00:00Z"), 18)).toBe(at("2026-12-11T17:00:00Z"));
  });
  it("R304 a collection at 23:30 Tunis (22:30Z) counts as that Tunis day, not the UTC one", () => {
    // Tunis date is 10 Dec, so due on 11 Dec 18:00 Tunis; a UTC-date reading would give 12 Dec.
    expect(handoverDueAt(at("2026-12-10T22:30:00Z"), 18)).toBe(at("2026-12-11T17:00:00Z"));
  });
  it("R304 a collection at 00:30 Tunis (23:30Z the day before) belongs to the Tunis day", () => {
    expect(handoverDueAt(at("2026-12-09T23:30:00Z"), 18)).toBe(at("2026-12-11T17:00:00Z"));
  });
  it("R304 nothing unremitted is never late", () => {
    expect(handoverLate(null, at("2030-01-01T00:00:00Z"), 18)).toBe(false);
  });
  it("R304 late from the due instant included, not before", () => {
    const collected = at("2026-12-10T09:00:00Z");
    expect(handoverLate(collected, at("2026-12-11T16:59:59Z"), 18)).toBe(false);
    expect(handoverLate(collected, at("2026-12-11T17:00:00Z"), 18)).toBe(true);
  });
});

describe("R304 cashMissionBlocked", () => {
  const base = {
    toCollectMillimes: 100_000,
    held: 0,
    ceiling: 500_000,
    oldestUnremittedAt: null as number | null,
    at: at("2026-12-11T10:00:00Z"),
    cutoffHour: 18,
    overrideActive: false,
  };
  it("R304 within the ceiling and nothing late is not blocked; exactly the ceiling is allowed", () => {
    expect(cashMissionBlocked(base)).toBeNull();
    expect(cashMissionBlocked({ ...base, held: 400_000 })).toBeNull();
  });
  it("R304 one millime above the ceiling is cashCeiling", () => {
    expect(cashMissionBlocked({ ...base, held: 400_001 })).toBe("cashCeiling");
  });
  it("R304 an override lifts the ceiling", () => {
    expect(cashMissionBlocked({ ...base, held: 900_000, overrideActive: true })).toBeNull();
  });
  it("R304 a late handover is cashNotRemitted, checked before the ceiling", () => {
    const late = { ...base, oldestUnremittedAt: at("2026-12-09T09:00:00Z") };
    expect(cashMissionBlocked(late)).toBe("cashNotRemitted");
    expect(cashMissionBlocked({ ...late, held: 900_000 })).toBe("cashNotRemitted");
  });
  it("R304 an override does not lift a late handover", () => {
    const late = { ...base, oldestUnremittedAt: at("2026-12-09T09:00:00Z"), overrideActive: true };
    expect(cashMissionBlocked(late)).toBe("cashNotRemitted");
  });
  it("R304 a mission with nothing to collect is never blocked", () => {
    expect(
      cashMissionBlocked({
        ...base,
        toCollectMillimes: 0,
        held: 900_000,
        oldestUnremittedAt: at("2026-12-01T09:00:00Z"),
      }),
    ).toBeNull();
  });
  it("R304 an unremitted collection that is not yet due does not block", () => {
    expect(
      cashMissionBlocked({ ...base, oldestUnremittedAt: at("2026-12-10T09:00:00Z") }),
    ).toBeNull();
  });
});

describe("R705 cashGap", () => {
  it("R705 gap is counted minus expected", () => {
    expect(cashGap(100_000, 98_000)).toBe(-2_000);
    expect(cashGap(100_000, 100_000)).toBe(0);
    expect(cashGap(100_000, 101_500)).toBe(1_500);
  });
});

describe("R702 R705 CC2 checkCashMove", () => {
  it("R702 declare: open with cash becomes declared", () => {
    expect(checkCashMove("open", { action: "declare", totalMillimes: 1 })).toEqual({
      ok: true,
      to: "declared",
    });
  });
  it("R702 declare: total 0 is noCash", () => {
    expect(checkCashMove("open", { action: "declare", totalMillimes: 0 })).toEqual({
      ok: false,
      reason: "noCash",
    });
  });
  it.each(["declared", "counted", "gapPending", "escalated", "closed"] as const)(
    "R702 declare from %s is notOpen",
    (s) => {
      expect(checkCashMove(s, { action: "declare", totalMillimes: 5 })).toEqual({
        ok: false,
        reason: "notOpen",
      });
    },
  );
  it("R702 declare in a wrong state is notOpen even with no cash", () => {
    expect(checkCashMove("closed", { action: "declare", totalMillimes: 0 })).toEqual({
      ok: false,
      reason: "notOpen",
    });
  });

  it("R705 count: gap 0 becomes counted without a reason", () => {
    expect(checkCashMove("declared", { action: "count", gapMillimes: 0 })).toEqual({
      ok: true,
      to: "counted",
    });
  });
  it("R705 count: gap 0 with a reason is counted too", () => {
    expect(
      checkCashMove("declared", { action: "count", gapMillimes: 0, reason: "rien à signaler" }),
    ).toEqual({ ok: true, to: "counted" });
  });
  it("R705 count: gap ≠ 0 needs a non-empty reason", () => {
    expect(checkCashMove("declared", { action: "count", gapMillimes: -500 })).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
    expect(checkCashMove("declared", { action: "count", gapMillimes: 500, reason: "   " })).toEqual(
      {
        ok: false,
        reason: "reasonRequired",
      },
    );
    expect(
      checkCashMove("declared", { action: "count", gapMillimes: 500, reason: "coin manquante" }),
    ).toEqual({
      ok: true,
      to: "counted",
    });
  });
  it.each(["open", "counted", "gapPending", "escalated", "closed"] as const)(
    "R705 count from %s is notDeclared",
    (s) => {
      expect(checkCashMove(s, { action: "count", gapMillimes: 0 })).toEqual({
        ok: false,
        reason: "notDeclared",
      });
    },
  );

  it("R702 confirm: agree and gap 0 closes the session", () => {
    expect(
      checkCashMove("counted", {
        action: "confirm",
        lateAnswerAllowed: false,
        agree: true,
        gapMillimes: 0,
      }),
    ).toEqual({
      ok: true,
      to: "closed",
    });
  });
  it("R702 confirm: agree with a gap goes to gapPending", () => {
    expect(
      checkCashMove("counted", {
        action: "confirm",
        lateAnswerAllowed: false,
        agree: true,
        gapMillimes: -1,
      }),
    ).toEqual({
      ok: true,
      to: "gapPending",
    });
  });
  it("R702 confirm: disagree goes to gapPending even with gap 0, with a reason", () => {
    expect(
      checkCashMove("counted", {
        action: "confirm",
        lateAnswerAllowed: false,
        agree: false,
        gapMillimes: 0,
        reason: "j'ai donné plus",
      }),
    ).toEqual({
      ok: true,
      to: "gapPending",
    });
  });
  it("R702 confirm: disagree without a reason is reasonRequired", () => {
    expect(
      checkCashMove("counted", {
        action: "confirm",
        lateAnswerAllowed: false,
        agree: false,
        gapMillimes: 0,
      }),
    ).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
  });
  it.each(["open", "declared", "gapPending", "escalated", "closed"] as const)(
    "R702 confirm from %s is notCounted",
    (s) => {
      expect(
        checkCashMove(s, {
          action: "confirm",
          lateAnswerAllowed: false,
          agree: true,
          gapMillimes: 0,
        }),
      ).toEqual({
        ok: false,
        reason: "notCounted",
      });
    },
  );

  const resolve = (
    status: Parameters<typeof checkCashMove>[0],
    ctx: Partial<Omit<Extract<CashMoveInput, { action: "resolve" }>, "action">>,
  ) =>
    checkCashMove(status, {
      action: "resolve",
      decision: "justified",
      resolverRole: "accountant",
      reason: "justifié",
      resolverId: "u2",
      counterId: "u1",
      withoutDriver: false,
      gapMillimes: -500,
      answerDueAt: null,
      at: 0,
      ...ctx,
    });
  it("R704 resolve: justified by the accountant closes", () => {
    expect(resolve("gapPending", { decision: "justified", resolverRole: "accountant" })).toEqual({
      ok: true,
      to: "closed",
    });
  });
  it("R704 resolve: unjustified by the accountant escalates", () => {
    expect(resolve("gapPending", { decision: "unjustified", resolverRole: "accountant" })).toEqual({
      ok: true,
      to: "escalated",
    });
  });
  it("R704 resolve: management closes from gapPending and from escalated", () => {
    expect(resolve("gapPending", { decision: "unjustified", resolverRole: "management" })).toEqual({
      ok: true,
      to: "closed",
    });
    expect(resolve("escalated", { decision: "unjustified", resolverRole: "management" })).toEqual({
      ok: true,
      to: "closed",
    });
    expect(resolve("escalated", { decision: "justified", resolverRole: "management" })).toEqual({
      ok: true,
      to: "closed",
    });
  });
  it("R704 resolve: the accountant cannot decide an escalated session", () => {
    expect(resolve("escalated", { decision: "justified", resolverRole: "accountant" })).toEqual({
      ok: false,
      reason: "notPending",
    });
  });
  it("CC2 R705 resolve: the person who counted cannot resolve (countedBySelf), in both roles", () => {
    expect(
      resolve("gapPending", {
        decision: "justified",
        resolverRole: "accountant",
        resolverId: "u1",
      }),
    ).toEqual({
      ok: false,
      reason: "countedBySelf",
    });
    expect(
      resolve("escalated", { decision: "justified", resolverRole: "management", resolverId: "u1" }),
    ).toEqual({
      ok: false,
      reason: "countedBySelf",
    });
  });
  it("R704 resolve: a reason is required", () => {
    expect(
      resolve("gapPending", { decision: "justified", resolverRole: "accountant", reason: "" }),
    ).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
  });
  it.each(["open", "declared", "counted", "closed"] as const)(
    "R704 resolve from %s is notPending",
    (s) => {
      expect(
        resolve(s, { decision: "justified", resolverRole: "management", resolverId: "u1" }),
      ).toEqual({
        ok: false,
        reason: "notPending",
      });
    },
  );
});

// Helmi, 23 Dec 2026: a counted gap the driver never answers is settled without them once the delay is over.
describe("R702 R704 R705 checkCashMove: a driver who never answers", () => {
  const DUE = Date.parse("2026-12-03T09:00:00.000Z");
  const settle = (
    status: CashSessionStatus,
    ctx: Partial<Omit<Extract<CashMoveInput, { action: "resolve" }>, "action">> = {},
  ) =>
    checkCashMove(status, {
      action: "resolve",
      decision: "justified",
      resolverRole: "accountant",
      reason: "injoignable",
      resolverId: "u2",
      counterId: "u1",
      withoutDriver: true,
      gapMillimes: -500,
      answerDueAt: DUE,
      at: DUE,
      ...ctx,
    });
  const no = (reason: string) => ({ ok: false, reason });

  it("R704 one ms before the delay is awaitingDriver; at it and after it the gap is settled", () => {
    expect(settle("counted", { at: DUE - 1 })).toEqual(no("awaitingDriver"));
    expect(settle("counted", { at: DUE })).toEqual({ ok: true, to: "closed" });
    expect(settle("counted", { at: DUE + 1 })).toEqual({ ok: true, to: "closed" });
  });
  it("R704 the decisions are those of a pending gap: the accountant escalates, management closes", () => {
    expect(settle("counted", { decision: "unjustified" })).toEqual({ ok: true, to: "escalated" });
    expect(settle("counted", { decision: "unjustified", resolverRole: "management" })).toEqual({
      ok: true,
      to: "closed",
    });
  });
  it("R703 a count with no gap has nothing to settle", () => {
    expect(settle("counted", { gapMillimes: 0 })).toEqual(no("notPending"));
  });
  it("R702 a driver who has answered meanwhile is read first (driverAnswered)", () => {
    expect(settle("gapPending")).toEqual(no("driverAnswered"));
  });
  it.each(["open", "declared", "escalated", "closed"] as const)(
    "R704 without the driver from %s is notPending",
    (s) => {
      expect(settle(s, { resolverRole: "management" })).toEqual(no("notPending"));
    },
  );
  it("CC2 R705 the counter, and a missing reason, are refused as on any gap", () => {
    expect(settle("counted", { resolverId: "u1" })).toEqual(no("countedBySelf"));
    expect(settle("counted", { reason: " " })).toEqual(no("reasonRequired"));
  });
  it("R705 without the flag a counted session is notPending, whatever the time", () => {
    expect(settle("counted", { withoutDriver: false, at: DUE + 1 })).toEqual(no("notPending"));
  });
  it("R705 missing facts never settle: no due time, no clock, no gap, no role", () => {
    const bad = (v: unknown) => v as never;
    expect(settle("counted", { answerDueAt: null })).toEqual(no("awaitingDriver"));
    expect(settle("counted", { answerDueAt: bad(undefined) })).toEqual(no("awaitingDriver"));
    expect(settle("counted", { at: bad(undefined) })).toEqual(no("awaitingDriver"));
    expect(settle("counted", { at: NaN })).toEqual(no("awaitingDriver"));
    expect(settle("counted", { gapMillimes: bad(undefined) })).toEqual(no("notPending"));
    expect(settle("counted", { resolverRole: bad("cashier") })).toEqual(no("notPending"));
    // only `true` is the flag
    expect(settle("counted", { withoutDriver: bad("true") })).toEqual(no("notPending"));
  });

  const late = (status: CashSessionStatus, agree: boolean, reason?: string, allowed = true) =>
    checkCashMove(status, {
      action: "confirm",
      agree,
      reason,
      gapMillimes: -500,
      lateAnswerAllowed: allowed,
    });
  it.each(["escalated", "closed"] as const)(
    "R702 a late answer on a %s session keeps its status; a disagreement needs a reason",
    (s) => {
      expect(late(s, true)).toEqual({ ok: true, to: s });
      expect(late(s, false, "je conteste")).toEqual({ ok: true, to: s });
      expect(late(s, false, "  ")).toEqual(no("reasonRequired"));
      expect(late(s, true, undefined, false)).toEqual(no("notCounted"));
    },
  );
  it.each(["open", "declared", "gapPending"] as const)(
    "R702 a late answer is not allowed from %s",
    (s) => {
      expect(late(s, true)).toEqual(no("notCounted"));
    },
  );
});

describe("R705 CC2 R702 checkCashMove fails closed on a missing input (GH-234 round 1)", () => {
  const bad = (input: unknown) => input as CashMoveInput;
  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["blank", "   "],
  ])("CC2 R705 resolve with a %s resolverId is countedBySelf", (_n, resolverId) => {
    expect(
      checkCashMove(
        "gapPending",
        bad({
          action: "resolve",
          decision: "justified",
          resolverRole: "accountant",
          reason: "ok",
          resolverId,
          counterId: "u1",
        }),
      ),
    ).toEqual({ ok: false, reason: "countedBySelf" });
  });
  it.each([
    ["missing", undefined],
    ["empty", ""],
  ])("CC2 R705 resolve with a %s counterId is countedBySelf", (_n, counterId) => {
    expect(
      checkCashMove(
        "escalated",
        bad({
          action: "resolve",
          decision: "justified",
          resolverRole: "management",
          reason: "ok",
          resolverId: "u2",
          counterId,
        }),
      ),
    ).toEqual({ ok: false, reason: "countedBySelf" });
  });
  it("R704 resolve without a decision is refused, never closed", () => {
    expect(
      checkCashMove(
        "gapPending",
        bad({
          action: "resolve",
          resolverRole: "management",
          reason: "ok",
          resolverId: "u2",
          counterId: "u1",
        }),
      ),
    ).toEqual({ ok: false, reason: "notPending" });
  });
  it("R705 count without a gap is never counted without a reason", () => {
    expect(checkCashMove("declared", bad({ action: "count" }))).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
    expect(checkCashMove("declared", bad({ action: "count", gapMillimes: Number.NaN }))).toEqual({
      ok: false,
      reason: "reasonRequired",
    });
  });
  it("R702 confirm without a gap never closes the session", () => {
    expect(
      checkCashMove("counted", bad({ action: "confirm", lateAnswerAllowed: false, agree: true })),
    ).toEqual({
      ok: true,
      to: "gapPending",
    });
  });
  it("R702 declare without a total is noCash", () => {
    expect(checkCashMove("open", bad({ action: "declare" }))).toEqual({
      ok: false,
      reason: "noCash",
    });
  });
});
