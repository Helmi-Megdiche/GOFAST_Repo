import { describe, expect, it } from "vitest";
import type { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { ContractsService, type ContractsPort } from "./contracts.service.ts";

// MER1 RV-22: what the input alone decides is answered by the service, before the port (the database) is called.

const merchant: Actor = { userId: "u1", accountId: "co1", role: "merchant" };
const ops: Actor = { userId: "u2", accountId: "u2", role: "operations" };

function setup() {
  const calls: string[] = [];
  const port = {
    async list() {
      calls.push("list");
      return { items: [], next_cursor: null };
    },
    async create() {
      calls.push("create");
      return { id: "k1" };
    },
    async approve() {
      calls.push("approve");
      return { id: "k1" };
    },
  } as unknown as ContractsPort;
  return {
    svc: new ContractsService({ port, now: () => new Date("2026-12-01T10:00:00Z") }),
    calls,
  };
}
const refused = async (f: () => unknown) => {
  try {
    await f();
  } catch (e) {
    return e as ApiError;
  }
  throw new Error("not refused");
};
const body = {
  company_id: "c",
  credit_limit_millimes: 0,
  payment_terms_days: 30,
  cod_cycle: "weekly" as const,
};

describe("ContractsService (R104, T36)", () => {
  it("R104 T36: company_id is a staff filter: a merchant gets 400 staffOnly and the port is not called; staff pass", async () => {
    const { svc, calls } = setup();
    const e = await refused(() => svc.list(merchant, { companyId: "co1", limit: 20 }));
    expect(e.code).toBe("VALIDATION_FAILED");
    expect(e.fields).toEqual([{ name: "company_id", reason: "staffOnly" }]);
    expect(calls).toEqual([]);
    await svc.list(ops, { companyId: "co1", limit: 20 });
    expect(calls).toEqual(["list"]);
  });

  it("RV-22: a limit that is negative or beyond 2^53, or terms outside 0..365, is 400 and the port is not called; limit 0 passes", async () => {
    const { svc, calls } = setup();
    for (const b of [
      { ...body, credit_limit_millimes: -1 },
      { ...body, credit_limit_millimes: 2 ** 53 },
      { ...body, payment_terms_days: 366 },
      { ...body, payment_terms_days: -1 },
    ])
      expect((await refused(() => svc.create(ops, b))).code).toBe("VALIDATION_FAILED");
    expect(calls).toEqual([]);
    await svc.create(ops, body);
    expect(calls).toEqual(["create"]);
  });

  it("a cursor the port refuses is 400 invalid", async () => {
    const svc = new ContractsService({
      port: { list: async () => "badCursor" } as unknown as ContractsPort,
    });
    const e = await refused(() => svc.list(ops, { cursor: "x", limit: 20 }));
    expect(e.fields).toEqual([{ name: "cursor", reason: "invalid" }]);
  });
});
