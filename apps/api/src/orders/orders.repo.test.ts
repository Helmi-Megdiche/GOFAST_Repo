import { Logger } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import { ApiError } from "../http/errors.ts";
import { definerErrorOf, OrdersRepo } from "./orders.repo.ts";
import type { OrderPlan } from "./orders.service.ts";

// GH-22 R503: a CHECK of the database (23514) on the order row can no longer be reached by a request, because the service
// refuses the slots first. If one gets there anyway, it is a bug of ours: a logged 500, never a silent one, and never a 4xx.

const pgError = (code: string, constraint: string) =>
  Object.assign(new Error("db"), { cause: { code, constraint } });

function planWith(fail: unknown, account = "active"): { repo: OrdersRepo; statements: string[] } {
  const statements: string[] = [];
  const tx = {
    execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
      const text = JSON.stringify(query.queryChunks ?? []);
      statements.push(text);
      // GH-23 B1: the first statement of the transaction reads the status of the account FOR SHARE.
      if (text.includes("from core.accounts")) return { rows: [{ status: account }] };
      if (text.includes("core.return_balance")) return { rows: [{ b: 0 }] };
      if (text.includes("insert into core.orders")) throw fail;
      if (
        text.includes("insert into core.addresses") ||
        text.includes("insert into core.recipients")
      )
        return { rows: [{ id: "00000000-0000-4000-8000-000000000001" }] };
      return { rows: [] };
    }),
  };
  const db = {
    withActor: (_a: unknown, fn: (t: unknown) => unknown) => fn(tx),
    withNoActor: (fn: (t: unknown) => unknown) => fn(tx),
  } as unknown as Db;
  return { repo: new OrdersRepo(db), statements };
}

const plan = (): OrderPlan =>
  ({
    scope: null,
    at: new Date("2026-11-20T10:00:00Z"),
    actor: { accountId: "a", userId: "a", role: "individual" },
    customer: null,
    quote: {
      id: "q",
      service: "standard",
      totalMillimes: 1,
      lines: [],
      priceListValidFrom: new Date(),
      departureZoneId: "z",
      arrivalZoneId: "z",
      fragile: false,
      packaging: false,
      declaredValueMillimes: null,
    },
    body: {
      sender: {
        name: "S",
        phone: "+21620000001",
        address: { text: "a" },
        slot: { start_at: "2026-11-21T10:00:00Z", end_at: "2026-11-21T09:00:00Z" },
      },
      recipient: { name: "R", phone: "+21620000002", address: { text: "b" } },
      parcel: { type: "small", parcels: [{ weight_g: 1 }], content: "x" },
      service: { code: "standard" },
      payment_mode: "cashPickup",
    },
    freightPayer: "sender",
    codMillimes: [0],
    proofLevels: ["none"],
    addressUnconfirmed: false,
    nullLines: [],
    markPhoneVerified: false,
    newTrackingNumber: () => "FG-AAAA-0001",
  }) as unknown as OrderPlan;

describe("GH-22 R503: a CHECK violation on the order row is a logged 500", () => {
  it("23514 becomes INTERNAL_ERROR and is logged with the constraint name, and no other 4xx", async () => {
    const log = vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const { repo } = planWith(pgError("23514", "orders_pickup_slot"));
    const error = (await repo.insert(plan()).catch((e) => e)) as ApiError;
    expect(error).toBeInstanceOf(ApiError);
    expect([error.code, error.status]).toEqual(["INTERNAL_ERROR", 500]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]?.[0])).toContain("orders_pickup_slot");
    log.mockRestore();
  });
});

describe("GH-22 RV-01: what the definers raise becomes the API's own answer", () => {
  const raised = (code: string) => Object.assign(new Error("db"), { cause: { code } });
  it("a lost race (40001) is a 409 conflict, never a 500", () => {
    const e = definerErrorOf(raised("40001"));
    expect([e?.code, e?.status]).toEqual(["STATE_CONFLICT", 409]);
  });
  it("#139: 40P01 and 55P03 are left to the error filter (409 busy plus the db_busy line), not mapped here", () => {
    for (const code of ["40P01", "55P03"])
      expect(definerErrorOf(raised(code)), code).toBeUndefined();
  });
  it("the definer's refusal of a final state (55000) is the 409 notCancellable on the field status", () => {
    const e = definerErrorOf(raised("55000"));
    expect([e?.code, e?.status, e?.fields]).toEqual([
      "STATE_CONFLICT",
      409,
      [{ name: "status", reason: "notCancellable" }],
    ]);
  });
  it("no data found is 404, insufficient privilege is 403, and anything else is not mapped", () => {
    expect(definerErrorOf(raised("P0002"))?.status).toBe(404);
    expect(definerErrorOf(raised("42501"))?.status).toBe(403);
    expect(definerErrorOf(raised("23505"))).toBeUndefined();
    expect(definerErrorOf(new Error("plain"))).toBeUndefined();
  });
});

describe("GH-23 B1 RV-20: the account is read FOR SHARE inside the write transaction, before anything is written", () => {
  it("a closed account is ACCESS_DENIED and not one insert is attempted; an active one reads the status first", async () => {
    const closed = planWith(pgError("23514", "x"), "closed");
    await expect(closed.repo.insert(plan())).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect(closed.statements.filter((t) => t.includes("insert into"))).toEqual([]);
    expect(closed.statements[0]).toContain("for share");
    // CONTROL: the same plan on an active account reaches the order insert.
    const active = planWith(pgError("23514", "x"));
    await expect(active.repo.insert(plan())).rejects.toBeDefined();
    expect(active.statements.some((t) => t.includes("insert into core.orders"))).toBe(true);
  });

  it("M4 (GH-182): the balance is read AFTER the account lock and BEFORE the first insert; a merchant plan does not read it", async () => {
    const t = planWith(pgError("23514", "x"));
    await expect(t.repo.insert({ ...plan(), returnFeeApplies: true })).rejects.toBeDefined();
    const at = (needle: string) => t.statements.findIndex((x) => x.includes(needle));
    expect(at("for share")).toBe(0);
    expect(at("core.return_balance")).toBeGreaterThan(at("for share"));
    expect(at("insert into")).toBeGreaterThan(at("core.return_balance"));
    const m = planWith(pgError("23514", "x"));
    await expect(m.repo.insert({ ...plan(), returnFeeApplies: false })).rejects.toBeDefined();
    expect(m.statements.some((x) => x.includes("core.return_balance"))).toBe(false);
  });
});
