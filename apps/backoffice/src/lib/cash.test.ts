import { describe, expect, it } from "vitest";
import { createApiClient } from "./api";
import {
  answerOverdue,
  hasGapToHandle,
  canCount,
  canExportCash,
  cashStatusKey,
  ceilingMark,
  canResolve,
  countCashSession,
  createAttemptKeys,
  fetchCashSessions,
  gapOf,
  refusalOf,
  resolveCashGap,
  summarize,
  type CashSession,
} from "./cash";

// GH-234 C4 FIN-06: T27, DR27 DR28 DR29, CC2 (R705): the cash reads and steps as A22 uses them.
const answering = (status: number, body: unknown = { error: { code: "X" } }) => {
  const seen: { line: string; key: string | null; body: string }[] = [];
  const client = createApiClient({
    baseUrl: "http://localhost",
    fetch: async (request) => {
      const url = new URL(request.url);
      seen.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        key: request.headers.get("idempotency-key"),
        body: await request.text(),
      });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  return { client, seen };
};
const ID = "9a1d7c1e-0a52-4c0e-9b6a-1c1a1f5b0d03";
const session = (over: Partial<CashSession>): CashSession =>
  ({
    id: ID,
    driver: { id: "d", name: "Karim T." },
    status: "open",
    late: false,
    expected: {
      total_millimes: 1000,
      b2b_millimes: 0,
      b2c_millimes: 0,
      cod_millimes: 400,
      freight_millimes: 600,
    },
    counted_millimes: null,
    counted_by: null,
    gap_millimes: null,
    ...over,
  }) as CashSession;

describe("fetchCashSessions", () => {
  it("sends status repeated and late as the contract names them", async () => {
    const { client, seen } = answering(200, { items: [], next_cursor: null });
    await fetchCashSessions(client, { status: ["open", "declared"], late: true, cursor: "c1" });
    expect(seen.map((s) => s.line)).toEqual([
      "GET /v1/cash-sessions?status=open&status=declared&late=true&cursor=c1",
    ]);
  });
  it("200 gives the items and the next cursor", async () => {
    const { client } = answering(200, { items: [{ id: "x" }], next_cursor: "n" });
    expect(await fetchCashSessions(client, {})).toEqual({
      status: "ok",
      items: [{ id: "x" }],
      nextCursor: "n",
    });
  });
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "rejected"],
    [500, "unavailable"],
  ])("%i is %s", async (code, expected) => {
    expect(await fetchCashSessions(answering(code).client, {})).toEqual({ status: expected });
  });
  it("a cut is unavailable", async () => {
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("down");
      },
    });
    expect(await fetchCashSessions(client, {})).toEqual({ status: "unavailable" });
  });
});

describe("the steps", () => {
  it("resolve posts the decision and the reason with the key, and the count never sends the expected amount (R705)", async () => {
    const a = answering(200, session({}));
    expect(
      (await resolveCashGap(a.client, ID, { decision: "justified", reason: "ok" }, "k1")).status,
    ).toBe("ok");
    expect(a.seen[0]).toMatchObject({ line: `POST /v1/cash-sessions/${ID}/resolve`, key: "k1" });
    expect(JSON.parse(a.seen[0]!.body)).toEqual({ decision: "justified", reason: "ok" });
    const b = answering(200, session({}));
    await countCashSession(b.client, ID, { counted_millimes: 900 }, "k2");
    expect(b.seen[0]).toMatchObject({ line: `POST /v1/cash-sessions/${ID}/count`, key: "k2" });
    expect(JSON.parse(b.seen[0]!.body)).toEqual({ counted_millimes: 900 });
  });
  it("CC2 a 403 SAME_ACTOR is the sameActor refusal, not a plain forbidden", async () => {
    const same = answering(403, {
      error: { code: "SAME_ACTOR", fields: [{ name: "id", reason: "countedBySelf" }] },
    });
    expect(
      await resolveCashGap(same.client, ID, { decision: "justified", reason: "x" }, "k"),
    ).toEqual({
      status: "refused",
      refusal: "sameActor",
    });
    expect(refusalOf(403, { error: { code: "ACCESS_DENIED" } })).toBe("forbidden");
  });
  it.each([
    [409, { error: { code: "KEY_REUSED" } }, "keyReused"],
    [
      409,
      { error: { code: "STATE_CONFLICT", fields: [{ reason: "notDeclared" }] } },
      "notDeclared",
    ],
    [409, { error: { code: "STATE_CONFLICT", fields: [{ reason: "notPending" }] } }, "notPending"],
    [409, { error: { code: "STATE_CONFLICT", fields: [{ reason: "busy" }] } }, "busy"],
    [
      422,
      { error: { code: "RULE_REFUSED", fields: [{ reason: "reasonRequired" }] } },
      "reasonRequired",
    ],
    [404, {}, "notFound"],
    [400, {}, "invalid"],
    [500, {}, null],
  ])("%i %j is %s", (status, body, expected) => {
    expect(refusalOf(status, body)).toBe(expected);
  });
  it("401 asks the session to read again and a cut is unavailable", async () => {
    expect(await countCashSession(answering(401).client, ID, { counted_millimes: 1 }, "k")).toEqual(
      { status: "unauthorized" },
    );
    const client = createApiClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        throw new TypeError("down");
      },
    });
    expect(await resolveCashGap(client, ID, { decision: "justified", reason: "x" }, "k")).toEqual({
      status: "unavailable",
    });
  });
});

describe("summarize", () => {
  it("adds expected, counted, the gaps still to handle and the closed ones", () => {
    const sum = summarize(
      [
        session({ id: "1" }),
        session({ id: "2", status: "gapPending", counted_millimes: 900, gap_millimes: -100 }),
        session({
          id: "3",
          status: "escalated",
          counted_millimes: 1100,
          gap_millimes: 100,
          driver: { id: "e", name: "Hela K." },
        }),
        session({ id: "4", status: "closed", counted_millimes: 1000, gap_millimes: 0 }),
      ],
      0,
    );
    expect(sum).toMatchObject({
      count: 4,
      expected: 4000,
      counted: 3000,
      countedCount: 3,
      gap: 200,
      gapCount: 2,
      closed: 1,
    });
    expect(sum.gapDrivers).toEqual(["Karim T.", "Hela K."]);
  });

  it("FIN-06 R703 the gap tile sums absolute gaps: -5000 and +5000 give 10000, never 0", () => {
    const sum = summarize(
      [
        session({ id: "1", status: "gapPending", counted_millimes: 0, gap_millimes: -5000 }),
        session({ id: "2", status: "escalated", counted_millimes: 0, gap_millimes: 5000 }),
      ],
      0,
    );
    expect(sum.gap).toBe(10000);
    expect(sum.gapCount).toBe(2);
  });
});

describe("who is offered what", () => {
  const gap = {
    status: "gapPending",
    counted_by: { id: "c", name: "C" },
    driver_answer_due_at: null,
  } as const;
  it("DR29 the accountant and management resolve a gap; others do not", () => {
    expect(canResolve("accountant", gap, "p", 0)).toBe(true);
    expect(canResolve("management", gap, "p", 0)).toBe(true);
    for (const r of [
      "operations",
      "logistics",
      "cashier",
      "agent",
      "customer_service",
      "admin",
    ] as const)
      expect(canResolve(r, gap, "p", 0)).toBe(false);
  });
  it("R704 only management decides an escalated session", () => {
    const esc = { ...gap, status: "escalated" } as const;
    expect(canResolve("management", esc, "p", 0)).toBe(true);
    expect(canResolve("accountant", esc, "p", 0)).toBe(false);
  });
  it("CC2 R705 whoever counted is not offered the step; nothing to resolve once closed or not counted", () => {
    expect(canResolve("accountant", gap, "c", 0)).toBe(false);
    expect(canResolve("management", { ...gap, status: "closed" }, "p", 0)).toBe(false);
    expect(canResolve("accountant", { ...gap, status: "declared" }, "p", 0)).toBe(false);
  });
  it("DR28 only the cashier counts, and only a declared session", () => {
    expect(canCount("cashier", { status: "declared" })).toBe(true);
    expect(canCount("cashier", { status: "open" })).toBe(false);
    expect(canCount("management", { status: "declared" })).toBe(false);
    expect(canCount("accountant", { status: "declared" })).toBe(false);
  });
  it("gapOf is counted minus expected", () => {
    expect(gapOf(900, 1000)).toBe(-100);
  });
});

describe("createAttemptKeys", () => {
  it("R202 a retry of the same content keeps its key; other content or a finished attempt takes a new one", () => {
    let n = 0;
    const keys = createAttemptKeys(() => `k${++n}`);
    expect(keys.forAttempt("a")).toBe("k1");
    expect(keys.forAttempt("a")).toBe("k1");
    expect(keys.forAttempt("b")).toBe("k2");
    keys.done();
    expect(keys.forAttempt("b")).toBe("k3");
  });
});

describe("ceilingMark", () => {
  const seg = (state: "ok" | "warn" | "reached") => ({
    held_millimes: 1,
    ceiling_millimes: 2,
    state,
  });
  it("T45 R701 reached wins over warn, warn on either segment, ok or no ceilings gives no mark", () => {
    expect(ceilingMark({ ceilings: { b2b: seg("warn"), b2c: seg("reached") } })).toBe("reached");
    expect(ceilingMark({ ceilings: { b2b: seg("warn"), b2c: seg("ok") } })).toBe("warn");
    expect(ceilingMark({ ceilings: { b2b: seg("ok"), b2c: seg("warn") } })).toBe("warn");
    expect(ceilingMark({ ceilings: { b2b: seg("ok"), b2c: seg("ok") } })).toBeNull();
    expect(ceilingMark({ ceilings: null })).toBeNull();
  });
});

// GH-466 RA16 (R702, R704, DR29): a gap the driver never answers is settled after the delay.
const DUE = "2026-12-12T16:00:00Z";
const AT = Date.parse(DUE);
const silent = session({
  status: "counted",
  counted_millimes: 900,
  gap_millimes: -100,
  counted_by: { id: "c", name: "Omar S." },
  driver_answer_due_at: DUE,
});

describe("R702 R704 DR29 a gap without the driver's answer", () => {
  it("is overdue from the due instant on, only for a counted session with a due date", () => {
    expect(answerOverdue(silent, AT - 1)).toBe(false);
    expect(answerOverdue(silent, AT)).toBe(true);
    expect(answerOverdue({ ...silent, driver_answer_due_at: null }, AT)).toBe(false);
    expect(answerOverdue({ ...silent, status: "gapPending" }, AT)).toBe(false);
  });
  it("can then be settled by the accountant or management, never the counter", () => {
    expect(canResolve("accountant", silent, "p", AT - 1)).toBe(false);
    expect(canResolve("accountant", silent, "p", AT)).toBe(true);
    expect(canResolve("management", silent, "p", AT)).toBe(true);
    expect(canResolve("accountant", silent, "c", AT)).toBe(false);
    for (const role of ["operations", "logistics", "cashier"] as const)
      expect(canResolve(role, silent, "p", AT)).toBe(false);
  });
  it("counts as a gap to handle once overdue", () => {
    expect(hasGapToHandle(silent, AT - 1)).toBe(false);
    expect(hasGapToHandle(silent, AT)).toBe(true);
    expect(summarize([silent], AT - 1)).toMatchObject({ gap: 0, gapCount: 0 });
    expect(summarize([silent], AT)).toMatchObject({ gap: 100, gapCount: 1 });
  });
  it("sends without_driver_answer only when asked to", async () => {
    const { client, seen } = answering(200, silent);
    await resolveCashGap(
      client,
      ID,
      { decision: "justified", reason: "n", without_driver_answer: true },
      "k",
    );
    expect(JSON.parse(seen[0]!.body)).toEqual({
      decision: "justified",
      reason: "n",
      without_driver_answer: true,
    });
  });
  it.each(["awaitingDriver", "driverAnswered"])("409 %s is its own refusal", (reason) => {
    expect(
      refusalOf(409, { error: { code: "STATE_CONFLICT", fields: [{ name: "id", reason }] } }),
    ).toBe(reason);
  });
});

describe("ZB5 FIN-06 DR27 DR29 export right and status of a row", () => {
  it("only the accountant and management export", () => {
    expect(
      (["management", "accountant", "operations", "logistics", "cashier"] as const).filter(
        canExportCash,
      ),
    ).toEqual(["management", "accountant"]);
  });
  it("late comes first, then an unanswered count, then the status", () => {
    const due = "2026-12-12T16:00:00Z";
    const after = Date.parse(due);
    const counted = session({ status: "counted", driver_answer_due_at: due });
    expect(cashStatusKey(counted, after - 1)).toBe("counted");
    expect(cashStatusKey(counted, after)).toBe("unanswered");
    expect(cashStatusKey({ ...counted, late: true }, after)).toBe("late");
    expect(cashStatusKey(session({ status: "declared", late: true }), after)).toBe("late");
  });
});
