import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import { ApiError } from "../http/errors.ts";
import type { Actor } from "../http/session.ts";
import { PROVISIONAL } from "../provisional.ts";
import {
  type CustomerLookupOut,
  type CustomersPort,
  CustomersService,
} from "./customers.service.ts";

// BO-04 DR12 GH-221: findCustomer, with a fake database. The real one is in staff-orders-db.int.test.ts and staff-orders.int.test.ts.

const keys = new Keys("k".repeat(40));
const agent: Actor = { accountId: "staff-agent-1", userId: "staff-agent-1", role: "agent" };
const other: Actor = { accountId: "op", userId: "op", role: "operations" };
const found: CustomerLookupOut = {
  id: "c1",
  kind: "customer",
  name: "Sami Test",
  phone_verified: true,
};

function build(result: CustomerLookupOut | null = found) {
  const port: CustomersPort = { find: vi.fn(async () => result) };
  const counts = new Map<string, number>();
  const limiter = {
    hit: vi.fn(async (k: string, limit: number, windowMs: number) => {
      counts.set(k, (counts.get(k) ?? 0) + 1);
      return {
        allowed: (counts.get(k) ?? 0) <= limit,
        count: counts.get(k)!,
        retryAfterMs: windowMs,
      };
    }),
  };
  return {
    service: new CustomersService({ port, keys, limiter: limiter as never }),
    port,
    limiter,
  };
}
const code = async (p: Promise<unknown>) => {
  const e = (await p.catch((x) => x)) as ApiError;
  expect(e).toBeInstanceOf(ApiError);
  return e;
};

describe("BO-04 DR12 GH-221: findCustomer", () => {
  it("answers the account the port found, as the contract's CustomerLookup", async () => {
    const t = build();
    await expect(t.service.find(agent, "+21620000001")).resolves.toEqual(found);
    expect(t.port.find).toHaveBeenCalledWith(agent, "+21620000001");
  });

  it("no match is 404 NOT_FOUND with no field (closed, staff, driver and unknown accounts all reach the port as `null`)", async () => {
    const e = await code(build(null).service.find(agent, "+21620000001"));
    expect([e.code, e.status, e.fields]).toEqual(["NOT_FOUND", 404, []]);
  });

  it("the limit is provisional (30 per 10 minutes), per staff user: the 31st lookup is 429 TOO_MANY_ATTEMPTS with Retry-After", async () => {
    expect(PROVISIONAL.customerLookupsPerStaff).toEqual({ limit: 30, windowMs: 600_000 });
    const t = build();
    for (let i = 0; i < 30; i++) await t.service.find(agent, "+21620000001");
    const e = await code(t.service.find(agent, "+21620000001"));
    expect([e.code, e.status, e.retryAfterSeconds]).toEqual(["TOO_MANY_ATTEMPTS", 429, 600]);
    expect(t.port.find).toHaveBeenCalledTimes(30);
    // Another staff user has their own count.
    await expect(t.service.find(other, "+21620000001")).resolves.toEqual(found);
  });

  it("a lookup that finds nothing counts too (the limit is on asking, so it stops a walk through the numbers)", async () => {
    const t = build(null);
    for (let i = 0; i < 30; i++)
      await code(t.service.find(agent, `+2162000${String(i).padStart(4, "0")}`));
    expect((await code(t.service.find(agent, "+21620009999"))).code).toBe("TOO_MANY_ATTEMPTS");
  });

  it("the counter key holds neither the phone nor the account id in clear (RV-18)", async () => {
    const t = build();
    await t.service.find(agent, "+21620000001");
    const key = t.limiter.hit.mock.calls[0]![0];
    expect(key).toMatch(/^rl:customer-lookup:/);
    expect(key).not.toContain("staff-agent-1");
    expect(key).not.toContain("2162000");
  });
});
