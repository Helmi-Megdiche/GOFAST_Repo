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

/** SEC3: what the database says of an account that is not stopped by any cap. */
const FACTS = { approved: false, delivered: false, recent: 0, waiting: 0, to_recipient: 0 };

function planWith(
  fail: unknown,
  account = "active",
  facts: Partial<typeof FACTS> = {},
): { repo: OrdersRepo; statements: string[] } {
  const statements: string[] = [];
  const tx = {
    execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
      const text = JSON.stringify(query.queryChunks ?? []);
      statements.push(text);
      // GH-23 B1: the first statement of the transaction reads the status of the account under a row lock.
      if (text.includes("from core.accounts")) return { rows: [{ status: account }] };
      if (text.includes("core.new_account_facts")) return { rows: [{ ...FACTS, ...facts }] };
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
  it("BO-04 core.edit_order: ED001 and ED002 are the 409 notEditable and missionOpen the service answers first", () => {
    for (const [code, reason] of [
      ["ED001", "notEditable"],
      ["ED002", "missionOpen"],
    ] as const) {
      const e = definerErrorOf(raised(code));
      expect([e?.status, e?.fields]).toEqual([409, [{ name: "status", reason }]]);
    }
  });
  it("no data found is 404, insufficient privilege is 403, and anything else is not mapped", () => {
    expect(definerErrorOf(raised("P0002"))?.status).toBe(404);
    expect(definerErrorOf(raised("42501"))?.status).toBe(403);
    expect(definerErrorOf(raised("23505"))).toBeUndefined();
    expect(definerErrorOf(new Error("plain"))).toBeUndefined();
  });
});

describe("GH-23 B1 RV-20: the account is read under a row lock inside the write transaction, before anything is written", () => {
  it("a closed account is ACCESS_DENIED and not one insert is attempted; an active one reads the status first", async () => {
    const closed = planWith(pgError("23514", "x"), "closed");
    await expect(closed.repo.insert(plan())).rejects.toMatchObject({ code: "ACCESS_DENIED" });
    expect(closed.statements.filter((t) => t.includes("insert into"))).toEqual([]);
    // APP-01: the one statement before it locks the same account row (it names an account that has no name), and only an active one.
    expect(closed.statements[0]).toContain("core.name_customer_from_order");
    expect(closed.statements[1]).toContain("for no key update");
    // CONTROL: the same plan on an active account reaches the order insert.
    const active = planWith(pgError("23514", "x"));
    await expect(active.repo.insert(plan())).rejects.toBeDefined();
    expect(active.statements.some((t) => t.includes("insert into core.orders"))).toBe(true);
  });

  it("M4 (GH-182): the balance is read AFTER the account lock and BEFORE the first insert; a merchant plan does not read it", async () => {
    const t = planWith(pgError("23514", "x"));
    await expect(t.repo.insert({ ...plan(), returnFeeApplies: true })).rejects.toBeDefined();
    const at = (needle: string) => t.statements.findIndex((x) => x.includes(needle));
    expect(at("for no key update")).toBe(1); // after the name of APP-01, the same row
    expect(at("core.return_balance")).toBeGreaterThan(at("for no key update"));
    expect(at("insert into")).toBeGreaterThan(at("core.return_balance"));
    const m = planWith(pgError("23514", "x"));
    await expect(m.repo.insert({ ...plan(), returnFeeApplies: false })).rejects.toBeDefined();
    expect(m.statements.some((x) => x.includes("core.return_balance"))).toBe(false);
  });
});

describe("SEC3 R104 CMD-06: the caps are asked again by the write, under the lock and before any insert", () => {
  it("SEC3: the facts are read after the account lock, and a refusal writes nothing", async () => {
    const t = planWith(pgError("23514", "x"), "active", { waiting: 3 });
    await expect(t.repo.insert(plan())).rejects.toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "account", reason: "tooManyUnconfirmed" }],
    });
    const at = (needle: string) => t.statements.findIndex((x) => x.includes(needle));
    expect(at("core.new_account_facts")).toBeGreaterThan(at("for no key update"));
    expect(at("insert into")).toBe(-1);
  });

  it("SEC3 R104: a company queues on its own lock before any row lock, and its COD is refused", async () => {
    const t = planWith(pgError("23514", "x"));
    const actor = { accountId: "c", userId: "a", role: "merchant" as const };
    const cod = plan();
    cod.body = { ...cod.body, parcel: { ...cod.body.parcel, cod_millimes: [5000] } };
    await expect(t.repo.insert({ ...cod, actor })).rejects.toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "parcel.cod_millimes", reason: "contractRequired" }],
    });
    const at = (needle: string) => t.statements.findIndex((x) => x.includes(needle));
    expect(at("pg_advisory_xact_lock")).toBe(0);
    expect(at("insert into")).toBe(-1);
  });
});

describe("#181 review: insertGuest keeps main's deadlock retry, the check under the lock, and audits the light account", () => {
  function guestRepo(created: boolean, balance = 0) {
    const statements: string[] = [];
    const retries: unknown[] = [];
    const tx = {
      execute: vi.fn(async (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query.queryChunks ?? []);
        statements.push(text);
        if (text.includes("light_account_for_order"))
          return {
            rows: [
              { id: "00000000-0000-4000-8000-0000000000aa", created, verified_before: !created },
            ],
          };
        if (text.includes("from core.accounts")) return { rows: [{ status: "active" }] };
        if (text.includes("core.new_account_facts")) return { rows: [FACTS] };
        if (text.includes("core.return_balance")) return { rows: [{ b: balance }] };
        if (text.includes("insert into core.orders")) throw pgError("23514", "x");
        if (
          text.includes("insert into core.addresses") ||
          text.includes("insert into core.recipients")
        )
          return { rows: [{ id: "00000000-0000-4000-8000-000000000001" }] };
        return { rows: [] };
      }),
    };
    const db = {
      withNoActor: (fn: (t: unknown) => unknown, retry?: unknown) => {
        retries.push(retry);
        return fn(tx);
      },
    } as unknown as Db;
    const base = { ...plan() } as Partial<OrderPlan>;
    delete base.actor;
    delete base.markPhoneVerified;
    delete base.autoConfirm;
    const guestPlan = {
      ...(base as Omit<OrderPlan, "actor" | "markPhoneVerified" | "autoConfirm">),
      returnFeeApplies: true,
      guest: { phone: "+21620000001", name: "Sami Invité", locale: "fr" as const },
      autoConfirmFor: () => () => false,
    };
    return { repo: new OrdersRepo(db), statements, retries, guestPlan };
  }

  // Mutation: call `this.db.withNoActor(fn)` with no retry name and the first assertion is red (a deadlock would be a 500 after the spend).
  it("runs in the createOrder deadlock retry (one retry on a fresh transaction), like a signed-in insert", async () => {
    const t = guestRepo(true);
    await expect(t.repo.insertGuest(t.guestPlan)).rejects.toBeDefined();
    expect(t.retries).toEqual(["createOrder"]);
  });

  it("R605 (review B1): the balance of the light account is read under its lock, before the first insert, as the last line", async () => {
    const t = guestRepo(true);
    await expect(t.repo.insertGuest(t.guestPlan)).rejects.toBeDefined();
    const at = (needle: string) => t.statements.findIndex((x) => x.includes(needle));
    expect(at("set_config")).toBeGreaterThan(at("light_account_for_order"));
    expect(at("core.return_balance")).toBeGreaterThan(at("for no key update"));
    expect(at("insert into core.addresses")).toBeGreaterThan(at("core.return_balance"));
    // a fee that appeared after the first read: refused, still before any write
    const owed = guestRepo(true, 5000);
    await expect(owed.repo.insertGuest(owed.guestPlan)).rejects.toMatchObject({
      code: "RULE_REFUSED",
      fields: [{ name: "payment_mode", reason: "returnFeeDue" }],
    });
    expect(owed.statements.some((x) => x.includes("insert into core.addresses"))).toBe(false);
  });

  // Mutation: write the audit row always (or never) and one of the two assertions is red.
  it("S1: an audit row `account.createLight` is written in the same transaction when THIS order made the account, with no phone and no name", async () => {
    const made = guestRepo(true);
    await expect(made.repo.insertGuest(made.guestPlan)).rejects.toBeDefined();
    const audit = made.statements.filter((x) => x.includes("gestion.audit_events"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toContain("account.createLight");
    expect(audit[0]).not.toContain("+21620000001");
    expect(audit[0]).not.toContain("Sami");
    // after the identity is set (the audit policy wants the actor to be the identity of the transaction), before the order rows
    const at = (needle: string) => made.statements.findIndex((x) => x.includes(needle));
    expect(at("gestion.audit_events")).toBeGreaterThan(at("set_config"));
    expect(at("gestion.audit_events")).toBeLessThan(at("insert into core.addresses"));
    const reused = guestRepo(false);
    await expect(reused.repo.insertGuest(reused.guestPlan)).rejects.toBeDefined();
    expect(reused.statements.some((x) => x.includes("gestion.audit_events"))).toBe(false);
  });
});
