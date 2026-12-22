import { describe, expect, it } from "vitest";
import type { Actor } from "../http/session.ts";
import { CodBalanceService, type CodBalancePort } from "./cod-balance.service.ts";

// MER9 RV-22: what the input alone decides is answered by the service; the clock is the API's (RV-08).

const accountant: Actor = { userId: "u1", accountId: "u1", role: "accountant" };
const NOW = new Date("2026-12-22T09:00:00Z");

function setup(result: "ok" | "badCursor" = "ok") {
  const calls: unknown[] = [];
  const port: CodBalancePort = {
    async get(_actor, at, q) {
      calls.push([at, q.payoutOn]);
      return result === "ok" ? ({ items: [] } as never) : "badCursor";
    },
  };
  return { svc: new CodBalanceService({ port, now: () => NOW }), calls };
}

describe("FIN-08 getCodBalance", () => {
  it("FIN-08 DR30: a day that is not a Tuesday is 400 notTuesday, a day that does not exist is invalid; no database call", async () => {
    const { svc, calls } = setup();
    for (const payoutOn of ["2026-12-21", "2026-12-23"])
      await expect(svc.get(accountant, { payoutOn, limit: 20 })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "payout_on", reason: "notTuesday" }],
      });
    await expect(svc.get(accountant, { payoutOn: "2026-02-30", limit: 20 })).rejects.toMatchObject({
      fields: [{ name: "payout_on", reason: "invalid" }],
    });
    expect(calls).toEqual([]);
  });

  it("FIN-08 DR30: a Tuesday to come goes to the database with the API's instant", async () => {
    const { svc, calls } = setup();
    await svc.get(accountant, { payoutOn: "2027-01-05", limit: 20 });
    expect(calls).toEqual([[NOW, "2027-01-05"]]);
  });

  it("FIN-08: a bad cursor is 400 invalid", async () => {
    const { svc } = setup("badCursor");
    await expect(
      svc.get(accountant, { payoutOn: "2026-12-22", cursor: "x", limit: 20 }),
    ).rejects.toMatchObject({ fields: [{ name: "cursor", reason: "invalid" }] });
  });
});
