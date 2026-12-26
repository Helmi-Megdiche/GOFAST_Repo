import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { OrdersRepo } from "./orders.repo.ts";
import { parseSearch } from "./staff-search.ts";

// BO-03 GH-221: the SQL the staff filters and the staff block make, with a fake transaction. The real one is in staff-orders-db.int.test.ts.

const dialect = new PgDialect();
const staff: Actor = { accountId: "st", userId: "st", role: "agent" };
const customer: Actor = { accountId: "cu", userId: "cu", role: "individual" };

function fake(rowsFor: (text: string) => Record<string, unknown>[] = () => []) {
  const queries: { text: string; params: unknown[] }[] = [];
  const tx = {
    execute: vi.fn(async (q: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(q);
      queries.push({ text, params });
      return { rows: rowsFor(text) };
    }),
  };
  const db = {
    withActor: (_a: unknown, fn: (t: unknown) => unknown) => fn(tx),
    withNoActor: (fn: (t: unknown) => unknown) => fn(tx),
  } as unknown as Db;
  return { repo: new OrdersRepo(db), queries };
}
const at = new Date("2026-12-15T10:00:00.000Z");

describe("BO-03 GH-221: listOrders SQL for the staff filters", () => {
  it("no staff filter adds nothing: the customer's query has no missions, no ilike, no zone test", async () => {
    const { repo, queries } = fake();
    await repo.list(customer, { limit: 5 });
    expect(queries[0]!.text).not.toMatch(/core\.missions|ilike|departure_zone_id\) = /);
  });

  it("q as a phone: an exact test on the sender and the recipient phone, bound, with no ilike", async () => {
    const { repo, queries } = fake();
    await repo.list(staff, { limit: 5, staff: { at, search: parseSearch("+21620000001") } });
    const q = queries[0]!;
    expect(q.text).toContain("o.sender_phone = $");
    expect(q.text).toContain("r.phone_e164 = $");
    expect(q.text).not.toContain("ilike");
    expect(q.params).toContain("+21620000001");
  });

  it("q as a name: ilike on the sender and the recipient name with the escaped pattern as a parameter (never in the text)", async () => {
    const { repo, queries } = fake();
    await repo.list(staff, { limit: 5, staff: { at, search: parseSearch("Sami%") } });
    const q = queries[0]!;
    expect(q.text).toContain("o.sender_name ilike $");
    expect(q.text).toContain("r.name ilike $");
    expect(q.text).not.toContain("Sami");
    expect(q.params).toContain("%Sami\\%%");
  });

  it("q as a tracking prefix: a like on the tracking number", async () => {
    const { repo, queries } = fake();
    await repo.list(staff, { limit: 5, staff: { at, search: parseSearch("fg-7k") } });
    expect(queries[0]!.text).toContain("o.tracking_number like $");
    expect(queries[0]!.params).toContain("FG-7K%");
  });

  it("service, zone (departure or arrival), driver_id (an ACTIVE mission), unassigned (confirmed, no active pickup mission)", async () => {
    const { repo, queries } = fake();
    const z = "11111111-1111-4111-8111-111111111111";
    await repo.list(staff, {
      limit: 5,
      staff: { at, service: ["express", "standard"], zone: z, driverId: z, unassigned: true },
    });
    const q = queries[0]!;
    expect(q.text).toContain("o.service in ($");
    expect(q.text).toMatch(
      /departure_zone_id, pa\.zone_id\) = \$\d+::uuid or coalesce\(o\.arrival_zone_id, ra\.zone_id\) = \$\d+::uuid/,
    );
    expect(q.text).toMatch(/m\.driver_id = \$\d+::uuid and m\.status in \(\$\d+, \$\d+, \$\d+\)/);
    expect(q.text).toMatch(
      /o\.status = 'confirmed' and not exists .* m\.kind = 'pickup' and m\.status in/,
    );
    // MISSION_ACTIVE of the domain, nothing else: refused, expired and finished are not "active".
    expect(q.params).toEqual(expect.arrayContaining(["proposed", "accepted", "arrived"]));
    expect(q.params).not.toEqual(expect.arrayContaining(["refused"]));
  });

  it("customer_record_id (BOR7, DR03): the orders a private customer or a company owns, one bound value", async () => {
    const { repo, queries } = fake();
    const id = "22222222-2222-4222-8222-222222222222";
    await repo.list(staff, { limit: 5, staff: { at, customerRecordId: id } });
    const q = queries[0]!;
    expect(q.text).toMatch(
      /\(o\.owner_account_id = \$\d+::uuid or o\.owner_company_id = \$\d+::uuid\)/,
    );
    expect(q.params.filter((p) => p === id)).toHaveLength(2);
  });

  it("`false` for unassigned and late is no filter", async () => {
    const { repo, queries } = fake();
    await repo.list(staff, { limit: 5, staff: { at, unassigned: false, late: false } });
    expect(queries[0]!.text).not.toMatch(/'confirmed'|core\.missions|::timestamptz and o\.status/);
  });

  it("late: an ETA in the past and a state that is not final (the final states of the domain, bound)", async () => {
    const { repo, queries } = fake();
    await repo.list(staff, { limit: 5, staff: { at, late: true } });
    const q = queries[0]!;
    expect(q.text).toMatch(/< \$\d+::timestamptz and o\.status not in/);
    expect(q.params).toEqual(
      expect.arrayContaining([at.toISOString(), "delivered", "canceled", "lost"]),
    );
  });
});

describe("BO-03 R105 GH-221: getOrder, staff block and actor", () => {
  const orderRow = {
    id: "o1",
    tracking_number: "FG-AAAA-0001",
    status: "confirmed",
    service: "standard",
    payment_mode: "cashPickup",
    freight_payer: "sender",
    total_millimes: 5000,
    lines: [],
    created_at: at,
    created_cursor: "x|y",
    pickup_slot_start: at,
    pickup_slot_end: at,
  };
  const rows = (text: string, extra: Record<string, Record<string, unknown>[]> = {}) => {
    if (text.includes("from core.orders o\n") || text.includes("o.tracking_number, o.status"))
      return [orderRow];
    for (const [needle, r] of Object.entries(extra)) if (text.includes(needle)) return r;
    return [];
  };

  it("a customer's read never touches accounts, missions or the actor definer, and gets null for the staff block and for every actor", async () => {
    const { repo, queries } = fake((t) =>
      t.includes("e.to_status, e.occurred_at from core.status_events")
        ? [{ seq: "1", to_status: "received", occurred_at: at }]
        : rows(t),
    );
    const detail = await repo.get(customer, "11111111-1111-4111-8111-111111111111");
    const all = queries.map((q) => q.text).join("\n");
    expect(all).not.toMatch(/actor|from core\.missions m|creator_kind/);
    expect(detail?.staff).toBeNull();
    expect(detail?.events).toEqual([{ status: "received", at: at.toISOString(), actor: null }]);
  });

  it("staff read the actor of each event through core.order_event_actors (the app cannot read actor_id); a closed account has no name", async () => {
    const { repo, queries } = fake((t) => {
      if (t.includes("core.order_event_actors"))
        return [
          { seq: "1", has_actor: false, actor_role: null, actor_name: null, actor_status: null },
          {
            seq: "2",
            has_actor: true,
            actor_role: "agent",
            actor_name: "Mehdi Test",
            actor_status: "active",
          },
          {
            seq: "3",
            has_actor: true,
            actor_role: "individual",
            actor_name: null,
            actor_status: "closed",
          },
        ];
      if (t.includes("e.to_status, e.occurred_at from core.status_events"))
        return [
          { seq: "1", to_status: "received", occurred_at: at },
          { seq: "2", to_status: "confirmed", occurred_at: at },
          { seq: "3", to_status: "canceled", occurred_at: at },
        ];
      if (t.includes("creator_kind"))
        return [{ creator_kind: "staff", hold_reasons: ["latePayment"] }];
      if (t.includes("from core.missions m"))
        return [
          {
            id: "m1",
            kind: "pickup",
            status: "accepted",
            driver_id: "d1",
            driver_name: "Driver Test",
            driver_phone: "+21620000009",
          },
        ];
      return rows(t);
    });
    const detail = await repo.get(staff, "11111111-1111-4111-8111-111111111111");
    expect(queries.map((q) => q.text).join("\n")).not.toContain("e.actor_id");
    expect(detail?.events.map((e) => e.actor)).toEqual([
      { kind: "system", name: null },
      { kind: "staff", name: "Mehdi Test" },
      { kind: "customer", name: null },
    ]);
    expect(detail?.staff).toEqual({
      recurring_order: null,
      channel: "phone",
      hold_reasons: ["latePayment"], // R209 BO-05
      driver: { id: "d1", name: "Driver Test", phone: "+21620000009" },
      active_mission: { id: "m1", kind: "pickup", status: "accepted" },
    });
  });

  it("RV-28: an event that the definer does not answer for (a claim of staff over a stored customer) fails the read, never a silent `system`", async () => {
    const { repo } = fake((t) => {
      if (t.includes("core.order_event_actors")) return [];
      if (t.includes("e.to_status, e.occurred_at from core.status_events"))
        return [{ seq: "1", to_status: "received", occurred_at: at }];
      return rows(t);
    });
    await expect(repo.get(staff, "11111111-1111-4111-8111-111111111111")).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
    });
  });

  it("no active mission: driver and active_mission are null, and an order made by its customer is `web`", async () => {
    const { repo } = fake((t) => {
      if (t.includes("creator_kind")) return [{ creator_kind: "customer", hold_reasons: [] }];
      return rows(t);
    });
    const detail = await repo.get(staff, "11111111-1111-4111-8111-111111111111");
    expect(detail?.staff).toEqual({
      recurring_order: null,
      channel: "web",
      hold_reasons: [],
      driver: null,
      active_mission: null,
    });
  });

  it("the mission read keeps only the active states of the domain", async () => {
    const { repo, queries } = fake(rows);
    await repo.get(staff, "11111111-1111-4111-8111-111111111111");
    const q = queries.find((x) => x.text.includes("from core.missions m"))!;
    expect(q.params).toEqual(expect.arrayContaining(["proposed", "accepted", "arrived"]));
    expect(q.params).not.toEqual(expect.arrayContaining(["refused", "expired", "finished"]));
  });
});
