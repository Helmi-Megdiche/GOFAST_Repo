import { describe, expect, it } from "vitest";
import type { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { codPayoutErrorOf } from "./cod-payouts.repo.ts";
import { CodPayoutsService, type CodPayoutsPort } from "./cod-payouts.service.ts";

// MER4 RV-22: what the input alone decides is answered by the service, before the port (the database) is called.

const accountant: Actor = { userId: "u1", accountId: "u1", role: "accountant" };

function setup() {
  const calls: string[] = [];
  const port = {
    async create() {
      calls.push("create");
      return { id: "p1" };
    },
  } as unknown as CodPayoutsPort;
  return { svc: new CodPayoutsService({ port, money: { isMoneyAdmin: async () => true } }), calls };
}

describe("FIN-08 createCodPayout", () => {
  it("FIN-08: a day that is not a Tuesday is 400 notTuesday and the database is not called", async () => {
    const { svc, calls } = setup();
    for (const payout_on of ["2026-12-21", "2026-12-23", "2026-12-27"])
      await expect(svc.create(accountant, { company_id: "c1", payout_on })).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name: "payout_on", reason: "notTuesday" }],
      } satisfies Partial<ApiError>);
    expect(calls).toEqual([]);
  });

  it("FIN-08: a Tuesday goes to the database", async () => {
    const { svc, calls } = setup();
    await svc.create(accountant, { company_id: "c1", payout_on: "2026-12-22" });
    expect(calls).toEqual(["create"]);
  });
});

describe("GES-05 what a closed month refuses of a COD payout", () => {
  it("GES-05 422 on transferred_on for a transfer, 409 on payout_on for a payout with a deduction", () => {
    expect(codPayoutErrorOf({ code: "22023", hint: "monthClosed" })).toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "transferred_on", reason: "monthClosed" }],
    });
    expect(codPayoutErrorOf({ code: "55000", hint: "monthClosed" })).toMatchObject({
      code: "STATE_CONFLICT",
      fields: [{ name: "payout_on", reason: "monthClosed" }],
    });
  });
});
