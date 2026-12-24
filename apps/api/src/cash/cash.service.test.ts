import { describe, expect, it } from "vitest";
import { type ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { cashErrorOf, missionCashErrorOf } from "./cash.repo.ts";
import { CashService } from "./cash.service.ts";
import type { CashPort, CashWrite, LockedCash } from "./cash.service.ts";

// GH-234 C3: the decisions of the cash routes under the lock, with a port that records what would be written (R702, R703, R705, CC2).

const actor = (role: Actor["role"], id = "u-me"): Actor => ({ userId: id, accountId: id, role });
const locked = (over: Partial<LockedCash> = {}): LockedCash => ({
  id: "s1",
  status: "declared",
  driverId: "d1",
  countedBy: null,
  expectedMillimes: 10_000,
  gapMillimes: null,
  totalMillimes: 10_000,
  driverAnswerDueAt: null,
  driverConfirmedAt: null,
  settledWithoutDriver: false,
  ...over,
});

function setup(facts: LockedCash) {
  const writes: CashWrite[] = [];
  const port = {
    async move(
      _a: Actor,
      _id: string,
      now: () => Date,
      decide: (f: LockedCash, at: Date) => CashWrite,
    ) {
      writes.push(decide(facts, now()));
      return { id: "s1" };
    },
  } as unknown as CashPort;
  return { svc: new CashService({ port, now: () => new Date("2026-12-01T10:00:00Z") }), writes };
}
const refused = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("not refused");
};

describe("FIN-06 R705 count", () => {
  it("DR28 R705 the gap is counted minus the expected amount read under the lock, never the body", async () => {
    const { svc, writes } = setup(locked());
    await svc.count(actor("cashier"), "s1", {
      counted_millimes: 9_000,
      reason: " coin manquante ",
    });
    expect(writes).toEqual([
      { action: "count", from: "declared", counted: 9_000, reason: "coin manquante" },
    ]);
  });
  it("R703 a gap with no reason (or only blanks) is 422 reasonRequired on reason, nothing written", async () => {
    const { svc, writes } = setup(locked());
    for (const reason of [undefined, "   "]) {
      const e = await refused(svc.count(actor("cashier"), "s1", { counted_millimes: 1, reason }));
      expect([e.code, e.fields]).toEqual([
        "RULE_REFUSED",
        [{ name: "reason", reason: "reasonRequired" }],
      ]);
    }
    expect(writes).toEqual([]);
  });
  it("R705 count on a session not declared is 409 notDeclared on status", async () => {
    const { svc } = setup(locked({ status: "open" }));
    const e = await refused(svc.count(actor("cashier"), "s1", { counted_millimes: 10_000 }));
    expect([e.code, e.fields]).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "notDeclared" }],
    ]);
  });
  it("R705 a reason with a NUL character is 400 before the lock (RV-22)", async () => {
    const { svc, writes } = setup(locked());
    const e = await refused(
      svc.count(actor("cashier"), "s1", { counted_millimes: 1, reason: "a\u0000b" }),
    );
    expect(e.code).toBe("VALIDATION_FAILED");
    expect(writes).toEqual([]);
  });
});

describe("FIN-06 D8 declare and R702 confirm", () => {
  it("D8 declare on an open session with cash writes the declared amount", async () => {
    const { svc, writes } = setup(locked({ status: "open" }));
    await svc.declare(actor("driver"), "s1", { declared_millimes: 9_000 });
    expect(writes).toEqual([{ action: "declare", from: "open", declared: 9_000 }]);
  });
  it("D8 declare with no cash is 422 noCash, on an already declared session 409 notOpen", async () => {
    const a = await refused(
      setup(locked({ status: "open", totalMillimes: 0 })).svc.declare(actor("driver"), "s1", {
        declared_millimes: 0,
      }),
    );
    expect([a.code, a.fields[0]?.reason]).toEqual(["RULE_REFUSED", "noCash"]);
    const b = await refused(
      setup(locked()).svc.declare(actor("driver"), "s1", { declared_millimes: 5 }),
    );
    expect([b.code, b.fields]).toEqual(["STATE_CONFLICT", [{ name: "status", reason: "notOpen" }]]);
  });
  it("R702 confirm: agree with the gap at 0 and disagree both come from the domain", async () => {
    const counted = locked({ status: "counted", gapMillimes: 0 });
    const { svc, writes } = setup(counted);
    await svc.confirm(actor("driver"), "s1", { agree: true });
    await svc.confirm(actor("driver"), "s1", { agree: false, reason: " non " });
    expect(writes).toEqual([
      { action: "confirm", from: "counted", agree: true, reason: null },
      { action: "confirm", from: "counted", agree: false, reason: "non" },
    ]);
  });
  it("R702 confirm without a reason when disagreeing is 422, on a not counted session 409 notCounted", async () => {
    const a = await refused(
      setup(locked({ status: "counted", gapMillimes: 0 })).svc.confirm(actor("driver"), "s1", {
        agree: false,
      }),
    );
    expect([a.code, a.fields]).toEqual([
      "RULE_REFUSED",
      [{ name: "reason", reason: "reasonRequired" }],
    ]);
    const b = await refused(setup(locked()).svc.confirm(actor("driver"), "s1", { agree: true }));
    expect(b.fields).toEqual([{ name: "status", reason: "notCounted" }]);
  });
});

describe("FIN-06 R704 R705 CC2 resolve", () => {
  const gap = (over: Partial<LockedCash> = {}) =>
    locked({ status: "gapPending", countedBy: "u-cashier", gapMillimes: -500, ...over });
  it("CC2 the person who counted gets 403 SAME_ACTOR, before the state check, nothing written", async () => {
    for (const status of ["gapPending", "escalated", "closed"] as const) {
      const { svc, writes } = setup(gap({ status }));
      const e = await refused(
        svc.resolve(actor("accountant", "u-cashier"), "s1", {
          decision: "justified",
          reason: "ok",
        }),
      );
      expect([e.code, e.fields]).toEqual(["SAME_ACTOR", []]);
      expect(writes).toEqual([]);
    }
  });
  it("R704 DR29 accountant and management resolve a gapPending session, the domain decides the rest", async () => {
    const { svc, writes } = setup(gap());
    await svc.resolve(actor("accountant"), "s1", { decision: "unjustified", reason: " non " });
    await svc.resolve(actor("management"), "s1", { decision: "justified", reason: "ok" });
    expect(writes).toEqual([
      {
        action: "resolve",
        from: "gapPending",
        decision: "unjustified",
        reason: "non",
        withoutDriver: false,
      },
      {
        action: "resolve",
        from: "gapPending",
        decision: "justified",
        reason: "ok",
        withoutDriver: false,
      },
    ]);
  });
  it("R704 an accountant on an escalated session is 409 notPending, a blank reason 422", async () => {
    const a = await refused(
      setup(gap({ status: "escalated" })).svc.resolve(actor("accountant"), "s1", {
        decision: "justified",
        reason: "ok",
      }),
    );
    expect([a.code, a.fields]).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "notPending" }],
    ]);
    const b = await refused(
      setup(gap()).svc.resolve(actor("management"), "s1", { decision: "justified", reason: "  " }),
    );
    expect([b.code, b.fields]).toEqual([
      "RULE_REFUSED",
      [{ name: "reason", reason: "reasonRequired" }],
    ]);
  });
});

// Helmi, 23 Dec 2026. The clock of `setup` is 2026-12-01T10:00:00Z.
describe("R704 R702 a driver who never answers", () => {
  const NOW = Date.parse("2026-12-01T10:00:00Z");
  const counted = (over: Partial<LockedCash> = {}) =>
    locked({
      status: "counted",
      countedBy: "u-cashier",
      gapMillimes: -500,
      driverAnswerDueAt: NOW,
      ...over,
    });
  const body = {
    decision: "justified",
    reason: "injoignable",
    without_driver_answer: true,
  } as const;

  it("R704 DR29 from the due instant the write says without the driver; one ms before it is 409 awaitingDriver", async () => {
    const ok = setup(counted());
    await ok.svc.resolve(actor("management"), "s1", body);
    expect(ok.writes).toEqual([
      {
        action: "resolve",
        from: "counted",
        decision: "justified",
        reason: "injoignable",
        withoutDriver: true,
      },
    ]);
    const early = setup(counted({ driverAnswerDueAt: NOW + 1 }));
    const e = await refused(early.svc.resolve(actor("management"), "s1", body));
    expect([e.code, e.fields]).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "awaitingDriver" }],
    ]);
    expect(early.writes).toEqual([]);
  });
  it("R702 once the driver has answered it is 409 driverAnswered, nothing written", async () => {
    const { svc, writes } = setup(counted({ status: "gapPending", driverAnswerDueAt: null }));
    const e = await refused(svc.resolve(actor("accountant"), "s1", body));
    expect([e.code, e.fields]).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "driverAnswered" }],
    ]);
    expect(writes).toEqual([]);
  });
  it("R702 a late answer is written from the unchanged status; once answered it is 409 notCounted", async () => {
    const settled = { status: "closed", gapMillimes: -500, settledWithoutDriver: true } as const;
    const open = setup(locked(settled));
    await open.svc.confirm(actor("driver"), "s1", { agree: false, reason: "non" });
    expect(open.writes).toEqual([
      { action: "confirm", from: "closed", agree: false, reason: "non" },
    ]);
    const done = setup(locked({ ...settled, driverConfirmedAt: "2026-12-01T09:00:00.000Z" }));
    const e = await refused(done.svc.confirm(actor("driver"), "s1", { agree: true }));
    expect(e.fields).toEqual([{ name: "status", reason: "notCounted" }]);
    expect(done.writes).toEqual([]);
  });
});

describe("FIN-06 RV-22 database errors", () => {
  const pg = (code: string, constraint?: string) => ({ code, constraint });
  it("maps the nets: one open session 409, the other-resolver CHECK 403 SAME_ACTOR, lost race 409, invalid 422", () => {
    expect(cashErrorOf(pg("23505", "cash_sessions_one_open"))?.code).toBe("STATE_CONFLICT");
    expect(cashErrorOf(pg("23514", "cash_sessions_other_resolver"))?.code).toBe("SAME_ACTOR");
    expect(cashErrorOf(pg("40001"))).toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "status" }],
    });
    expect(cashErrorOf(pg("22023"))?.code).toBe("RULE_REFUSED");
    expect(cashErrorOf(pg("P0002"))?.code).toBe("NOT_FOUND");
    expect(cashErrorOf(pg("42501"))?.code).toBe("ACCESS_DENIED");
    expect(cashErrorOf(pg("23514", "other"))).toBeUndefined();
  });
});

describe("FIN-06 S3 amounts", () => {
  it("S3 R705 declared_millimes and counted_millimes must be safe whole numbers, 0 or more: 400 VALIDATION_FAILED on that field before any DB call", async () => {
    const calls: string[] = [];
    const port = {
      async move() {
        calls.push("move");
        return { id: "s1" };
      },
    } as unknown as CashPort;
    const svc = new CashService({ port, now: () => new Date("2026-12-01T10:00:00Z") });
    for (const bad of [Number("9007199254740993"), 1e19, -1, 1.5, Number.NaN]) {
      const d = await refused(svc.declare(actor("driver"), "s1", { declared_millimes: bad }));
      expect([d.code, d.fields]).toEqual([
        "VALIDATION_FAILED",
        [{ name: "declared_millimes", reason: "invalid" }],
      ]);
      const c = await refused(svc.count(actor("cashier"), "s1", { counted_millimes: bad }));
      expect([c.code, c.fields]).toEqual([
        "VALIDATION_FAILED",
        [{ name: "counted_millimes", reason: "invalid" }],
      ]);
    }
    expect(calls).toEqual([]);
  });
});

describe("LIV-08 R703 enterMissionCash", () => {
  const entering = () => {
    const entries: unknown[] = [];
    const port = {
      async enter(_a: Actor, mission: string, _now: () => Date, entry: unknown) {
        entries.push([mission, entry]);
        return { mission_id: mission };
      },
    } as unknown as CashPort;
    return { svc: new CashService({ port, now: () => new Date("2026-12-01T10:00:00Z") }), entries };
  };
  it("T27 null stays null, a reason and a trimmed note go to the definer, a blank note is null", async () => {
    const { svc, entries } = entering();
    const me = actor("driver");
    await svc.enterMissionCash(me, "m1", { collected_millimes: null });
    await svc.enterMissionCash(me, "m1", {
      collected_millimes: 500,
      reason: "other",
      reason_note: "  billet déchiré ",
    });
    await svc.enterMissionCash(me, "m1", {
      collected_millimes: 1,
      reason: "paidLess",
      reason_note: " ",
    });
    expect(entries).toEqual([
      ["m1", { collected: null, reason: null, note: null }],
      ["m1", { collected: 500, reason: "other", note: "billet déchiré" }],
      ["m1", { collected: 1, reason: "paidLess", note: null }],
    ]);
  });
  it("T27 an amount that is not a safe whole number, or a note with a NUL, is 400 before any write", async () => {
    const { svc, entries } = entering();
    for (const body of [
      { collected_millimes: 2 ** 53 },
      { collected_millimes: 1.5 },
      { collected_millimes: -1 },
      { collected_millimes: 0, reason: "paidLess" as const },
      { collected_millimes: 10, reason: "other" as const, reason_note: "a\u0000b" },
    ]) {
      const e = await refused(svc.enterMissionCash(actor("driver"), "m1", body));
      expect(e.code).toBe("VALIDATION_FAILED");
    }
    expect(entries).toEqual([]);
  });
  it("T27 a 0 amount answers 400 on collected_millimes and changes nothing", async () => {
    const { svc, entries } = entering();
    const e = await refused(svc.enterMissionCash(actor("driver"), "m1", { collected_millimes: 0 }));
    expect(e.code).toBe("VALIDATION_FAILED");
    expect(JSON.stringify(e)).toContain("collected_millimes");
    expect(entries).toEqual([]);
  });
  const pg = (code: string, hint?: string) =>
    new Error("Failed query", { cause: Object.assign(new Error("db"), { code, hint }) });
  it("T27 the definer's refusals are the contract's: 409 notFinished, notOpen, alreadyEntered; 422 noCash, reasonRequired; 400 required; 404", () => {
    const of = (code: string, hint?: string) => {
      const e = missionCashErrorOf(pg(code, hint))!;
      return [e.code, e.fields];
    };
    expect(of("55000", "notFinished")).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "notFinished" }],
    ]);
    expect(of("40001", "notOpen")).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "notOpen" }],
    ]);
    expect(of("40001", "alreadyEntered")).toEqual([
      "STATE_CONFLICT",
      [{ name: "mission_id", reason: "alreadyEntered" }],
    ]);
    expect(of("22023", "noCash")).toEqual([
      "RULE_REFUSED",
      [{ name: "collected_millimes", reason: "noCash" }],
    ]);
    expect(of("22023", "reasonRequired")).toEqual([
      "RULE_REFUSED",
      [{ name: "reason", reason: "reasonRequired" }],
    ]);
    expect(of("22023", "noteRequired")).toEqual([
      "VALIDATION_FAILED",
      [{ name: "reason_note", reason: "required" }],
    ]);
    expect(of("P0002")[0]).toBe("NOT_FOUND");
    expect(of("22023", "monthClosed")).toEqual([
      "STATE_CONFLICT",
      [{ name: "status", reason: "notOpen" }],
    ]); // GES-05: collected in a closed month
    expect(missionCashErrorOf(pg("55000"))?.fields).toEqual([
      { name: "status", reason: "notCancellable" },
    ]);
  });
});
