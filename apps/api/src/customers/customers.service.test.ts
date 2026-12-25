import { describe, expect, it, vi } from "vitest";
import { Keys } from "../auth/crypto.ts";
import type { SendResult, VerifyResult } from "../auth/phone-check.ts";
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
  const port: CustomersPort = {
    find: vi.fn(async () => result),
    phoneState: vi.fn(async () => "none" as const),
    findOrMake: vi.fn(async () => found),
    enqueueCode: vi.fn(async () => {}),
  };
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
  const checks = {
    send: vi.fn(async (): Promise<SendResult> => ({ ok: true, expiresAt: 0, resendAt: 0 })),
    verify: vi.fn(async (): Promise<VerifyResult> => ({ ok: true, checkId: "k", validUntil: 0 })),
    consume: vi.fn(async () => true),
  };
  return {
    service: new CustomersService({ port, keys, limiter: limiter as never, checks }),
    port,
    limiter,
    checks,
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

const PHONE = "+21620000001";

describe("BO-04 R102: the code of a phone order's new caller", () => {
  const send = (t: ReturnType<typeof build>, actor = agent) =>
    t.service.sendPhoneCode(actor, { phone: PHONE, locale: "ar" });
  const verify = (t: ReturnType<typeof build>, actor = agent) =>
    t.service.verifyPhoneCode(actor, { phone: PHONE, locale: "ar", code: "123456" });

  it("BO-04 R102: sends a code of its own purpose and queues the SMS in the caller's language", async () => {
    const t = build();
    await expect(send(t)).resolves.toEqual({
      expires_at: "1970-01-01T00:00:00.000Z",
      resend_at: "1970-01-01T00:00:00.000Z",
    });
    const code = vi.mocked(t.port.enqueueCode).mock.calls[0]![0].code;
    expect(code).toMatch(/^\d{6}$/);
    expect(t.checks.send).toHaveBeenCalledWith(PHONE, "customerPhone", code);
    expect(t.port.enqueueCode).toHaveBeenCalledWith({
      kind: "code",
      purpose: "customerPhone",
      phone: PHONE,
      code,
      locale: "ar",
    });
  });

  it.each([
    ["verified", "phoneVerified"],
    ["notCustomer", "phoneTaken"],
  ] as const)(
    "BO-04 R101: a %s phone is 422 %s, nothing sent or counted for the phone",
    async (state, reason) => {
      const t = build();
      vi.mocked(t.port.phoneState).mockResolvedValue(state);
      const e = await code(send(t));
      expect([e.code, e.fields]).toEqual(["RULE_REFUSED", [{ name: "phone", reason }]]);
      expect(t.checks.send).not.toHaveBeenCalled();
      expect(t.port.enqueueCode).not.toHaveBeenCalled();
    },
  );

  it("BO-04: sends are limited per staff user (provisional, 20 per 10 minutes), before the phone is read", async () => {
    expect(PROVISIONAL.customerPhoneCodesPerStaff).toEqual({ limit: 20, windowMs: 600_000 });
    const t = build();
    for (let i = 0; i < 20; i++) await send(t);
    const e = await code(send(t));
    expect([e.code, e.retryAfterSeconds]).toEqual(["TOO_MANY_ATTEMPTS", 600]);
    expect(t.port.phoneState).toHaveBeenCalledTimes(20);
    await send(t, other);
  });

  it("BO-04 R102: a send the phone's own limits refuse is 429 and queues nothing", async () => {
    const t = build();
    t.checks.send.mockResolvedValue({ ok: false, retryAfterMs: 30_000 });
    const e = await code(send(t));
    expect([e.code, e.retryAfterSeconds]).toEqual(["TOO_MANY_ATTEMPTS", 30]);
    expect(t.port.enqueueCode).not.toHaveBeenCalled();
  });

  it("BO-04 R102: the right code is spent once, then the account is found or made", async () => {
    const t = build();
    await expect(verify(t)).resolves.toEqual(found);
    expect(t.checks.verify).toHaveBeenCalledWith(PHONE, "customerPhone", "123456");
    expect(t.checks.consume).toHaveBeenCalledWith("k", PHONE, "customerPhone");
    expect(t.port.findOrMake).toHaveBeenCalledWith(agent, PHONE, "ar");
  });

  it("BO-04 R102: a wrong code is 422 on `code` with the tries left, a locked one 429; nothing is made", async () => {
    const t = build();
    t.checks.verify.mockResolvedValue({ ok: false, reason: "wrong", attemptsLeft: 4 });
    const e = await code(verify(t));
    expect([e.code, e.fields]).toEqual([
      "RULE_REFUSED",
      [{ name: "code", reason: "wrong", details: { attempts_left: 4 } }],
    ]);
    t.checks.verify.mockResolvedValue({ ok: false, reason: "locked", retryAfterMs: 1000 });
    expect((await code(verify(t))).code).toBe("TOO_MANY_ATTEMPTS");
    expect(t.port.findOrMake).not.toHaveBeenCalled();
  });

  it("BO-04 R101: a phone that became a staff or driver one since the send is 422 phoneTaken", async () => {
    const t = build();
    vi.mocked(t.port.findOrMake).mockResolvedValue(null);
    expect((await code(verify(t))).fields).toEqual([{ name: "phone", reason: "phoneTaken" }]);
  });

  it("BO-04: tries are limited per staff user (provisional, 60 per 10 minutes)", async () => {
    expect(PROVISIONAL.customerPhoneTriesPerStaff).toEqual({ limit: 60, windowMs: 600_000 });
    const t = build();
    for (let i = 0; i < 60; i++) await verify(t);
    expect((await code(verify(t))).code).toBe("TOO_MANY_ATTEMPTS");
    expect(t.checks.verify).toHaveBeenCalledTimes(60);
  });
});
