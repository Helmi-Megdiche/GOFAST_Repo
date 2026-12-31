/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  recurringServices,
  runRecurringOrders,
  type RecurringServices,
} from "../orders/recurring-orders-job.ts";
import type { Tx } from "../db/index.ts";
import type { Actor } from "../http/session.ts";
import { runRecurringSms } from "../orders/recurring-sms.ts";
import { liftCaps, useRealCaps } from "./new-account-caps.ts";
import { startOrderWorld, type OrderWorld, type Who } from "./order-mail-setup.ts";
import { expectDbError } from "./harness.ts";
import { addPriceList, removePriceLists } from "./price-grid.ts";

// CMD-11, R205, R206: the recurring orders over HTTP and the worker's job, on a real database, with a moved clock. All data is fake.
const ORIGIN = "https://gofast.example";
const HOUR = 3_600_000;
/** Monday 1 March 2027, 09:00 in Tunis (UTC+1). Every instant of this file comes from it. */
const BASE = Date.parse("2027-03-01T08:00:00Z");
/** Wednesdays 3, 10 and 17 March, 10:00 in Tunis. */
const D1 = { day: "2027-03-03", start_at: "2027-03-03T09:00:00.000Z" };
const D2 = { day: "2027-03-10", start_at: "2027-03-10T09:00:00.000Z" };
const D3 = { day: "2027-03-17", start_at: "2027-03-17T09:00:00.000Z" };
const due = (d: { start_at: string }) => Date.parse(d.start_at) - 24 * HOUR;

let clock = BASE;
const now = () => new Date(clock);
let world: OrderWorld;
let services: RecurringServices;
const grids: string[] = [];
let retryFee: string;

beforeAll(async () => {
  world = await startOrderWorld({ now });
  services = recurringServices({
    db: world.appDb,
    redis: world.redis,
    authSecret: "s".repeat(40),
    now,
  });
  retryFee = (await world.q("select retry_fee_millimes as f from core.pricing_settings")).rows[0].f;
}, 240_000);
afterAll(async () => world?.stop());
beforeEach(async () => {
  clock = BASE;
  await world.q("update core.recurring_orders set stopped_at = now() where stopped_at is null");
  await world.q("delete from core.outbox where topic = 'sms.recurring'");
  if (grids.length) await removePriceLists(world.q, grids.splice(0));
  await world.q("update core.pricing_settings set retry_fee_millimes = $1", [retryFee]);
});

const call = (who: Who | null, method: "GET" | "POST", url: string, body?: unknown, key?: string) =>
  world.app.inject({
    method,
    url,
    remoteAddress: "10.62.0.1",
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": key ?? randomUUID() } : {}),
    },
  });
const ok = async (res: ReturnType<typeof call>, status = 200) => {
  const r = await res;
  expect(r.statusCode, r.body).toBe(status);
  return r.json();
};
const reason = async (res: ReturnType<typeof call>, status = 422) =>
  (await ok(res, status)).error.fields?.[0]?.reason as string;

const count = async (text: string, values: unknown[] = []) =>
  (await world.q(`select count(*)::int as n from ${text}`, values)).rows[0].n as number;
const made = (id: string) =>
  count("core.orders where idempotency_scope like $1", [`recurring:${id}:%`]);
const smsRows = () => count("core.outbox where topic = 'sms.recurring'");

const job = () => runRecurringOrders(world.workerDb, services, now);

const address = ({ pin, zone_id, ...a }: any) => ({
  ...a,
  ...(pin ? { pin } : {}),
  ...(zone_id ? { zone_id } : {}),
});
/** A quote for what a copy holds, at this pickup start. */
const quoteFor = async (who: Who, c: any, startAt: string, promo?: string) =>
  ok(
    call(who, "POST", "/v1/quotes", {
      service: c.service,
      parcel_type: c.parcel.type,
      parcels: c.parcel.parcels,
      fragile: c.parcel.fragile,
      declared_value_millimes: c.parcel.declared_value_millimes,
      packaging: c.parcel.packaging,
      departure: address(c.sender.address),
      arrival: address(c.recipient.address),
      pickup_start_at: startAt,
      ...(promo ? { promo_code: promo } : {}),
    }),
    201,
  );

/** A past order of `who`, finished. */
async function source(who: Who, over: (body: any) => void = () => {}, status = "delivered") {
  const body = (await world.orderBody(who)) as any;
  body.sender.slot = {
    start_at: new Date(clock + 24 * HOUR).toISOString(),
    end_at: new Date(clock + 26 * HOUR).toISOString(),
  };
  over(body);
  const order = await world.place(who, randomUUID(), body);
  if (status !== "received")
    await world.q("update core.orders set status = $2 where id = $1", [order.id, status]);
  return order;
}

async function createBody(who: Who, sourceId: string, over: Record<string, unknown> = {}) {
  const c = await ok(call(who, "GET", `/v1/orders/${sourceId}/copy`));
  const quote = await quoteFor(who, c, D1.start_at);
  return {
    source_order_id: sourceId,
    weekdays: [3],
    pickup_start: "10:00",
    pickup_end: "12:00",
    payment_mode: "cashPickup",
    quote_id: quote.id,
    accepted_total_millimes: quote.total_millimes,
    terms_accepted: true,
    ...over,
  };
}
async function recurring(
  who: Who,
  opts: { source?: (body: any) => void; create?: Record<string, unknown>; sourceId?: string } = {},
) {
  const sourceId = opts.sourceId ?? (await source(who, opts.source)).id;
  const body = await createBody(who, sourceId, opts.create);
  return ok(call(who, "POST", "/v1/recurring-orders", body), 201);
}
const read = (who: Who, id: string) => ok(call(who, "GET", `/v1/recurring-orders/${id}`));
const sayYes = async (
  who: Who,
  id: string,
  day: { day: string; start_at: string },
  over: Record<string, unknown> = {},
  key?: string,
) => {
  const detail = await read(who, id);
  const quote = await quoteFor(who, detail.copy, day.start_at);
  return call(
    who,
    "POST",
    `/v1/recurring-orders/${id}/days/${day.day}/order`,
    { quote_id: quote.id, accepted_total_millimes: quote.total_millimes, ...over },
    key,
  );
};
const newGrid = async (millimes: number) => {
  grids.push(
    await addPriceList(world.q, [{ service: "standard", millimes }], { validFrom: now() }),
  );
};
const lastDay = async (who: Who, id: string) => (await read(who, id)).recent_days[0];

/** The job with something done between the quote and the write of one recurring order. */
const jobWhile = async (during: () => Promise<unknown>) => {
  const quote = services.pricing.quote.bind(services.pricing);
  let done = false;
  let failed: unknown;
  const pricing = {
    quote: async (...args: Parameters<typeof quote>) => {
      const q = await quote(...args);
      if (!done) {
        done = true;
        // the job would take a failure here for one of its own row
        await during().catch((error: unknown) => (failed = error));
      }
      return q;
    },
  };
  await runRecurringOrders(world.workerDb, { ...services, pricing }, now);
  expect([done, failed]).toEqual([true, undefined]);
};

describe("CMD-11: recurring orders", () => {
  it("CMD-11: creation makes no order, and shows the next day and the agreed total", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const r = await recurring(who, { sourceId: order.id });
    expect(r).toMatchObject({
      source_order_id: order.id,
      tracking_number: order.tracking_number,
      recipient_name: "Destinataire Test",
      weekdays: [3],
      pickup_start: "10:00",
      pickup_end: "12:00",
      service: "standard",
      payment_mode: "cashPickup",
      next_day: { day: D1.day, start_at: D1.start_at, end_at: "2027-03-03T11:00:00.000Z" },
      waiting: [],
      recent_days: [],
      created_at: new Date(BASE).toISOString(),
      stopped_at: null,
    });
    expect(r.agreed_total_millimes).toBeGreaterThan(0);
    expect(await made(r.id)).toBe(0);
    expect((await ok(call(who, "GET", "/v1/recurring-orders"))).items[0]).toEqual(r);
  });

  it("CMD-11 R205 R202: the same price: one order 24 h before, two passes and two at once make one, then the next week", async () => {
    const who = await world.account("individual");
    const a = await recurring(who);
    clock = due(D1);
    await job();
    await job();
    expect(await made(a.id)).toBe(1);

    const seen = await read(who, a.id);
    expect(seen.next_day.day).toBe(D2.day);
    expect(seen.recent_days).toMatchObject([{ day: D1.day, state: "ordered", reason: null }]);
    const order = await ok(call(who, "GET", `/v1/orders/${seen.recent_days[0].order_id}`));
    expect(order.tracking_number).toBe(seen.recent_days[0].tracking_number);
    expect(order.total_millimes).toBe(a.agreed_total_millimes);
    const slot = await world.q(
      "select pickup_slot_start s, pickup_slot_end e from core.orders where id = $1",
      [order.id],
    );
    expect([slot.rows[0].s.toISOString(), slot.rows[0].e.toISOString()]).toEqual([
      D1.start_at,
      "2027-03-03T11:00:00.000Z",
    ]);

    clock = due(D2);
    await Promise.all([job(), job()]);
    expect(await made(a.id)).toBe(2);
    expect((await read(who, a.id)).next_day.day).toBe(D3.day);
    expect(await smsRows()).toBe(0);
  });

  it("CMD-11: nothing is made earlier than 24 h before the pickup", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    clock = due(D1) - 1000;
    await job();
    expect(await made(r.id)).toBe(0);
    expect((await read(who, r.id)).recent_days).toEqual([]);
    clock = due(D1);
    await job();
    expect(await made(r.id)).toBe(1);
  });

  for (const [what, change] of [
    ["a dearer grid", () => newGrid(19000)],
    ["a cheaper grid", () => newGrid(1000)],
    [
      "only a fee changed",
      () =>
        world.q("update core.pricing_settings set retry_fee_millimes = retry_fee_millimes + 500"),
    ],
  ] as const) {
    it(`CMD-11 R205 R206: ${what}: the day waits for a yes, and the new price then goes alone`, async () => {
      const who = await world.account("individual");
      const r = await recurring(who);
      clock = due(D1);
      await change();
      await job();
      await job();
      expect(await made(r.id)).toBe(0);
      expect(await smsRows()).toBe(1);
      const waiting = await read(who, r.id);
      expect(waiting.waiting).toEqual([
        {
          day: D1.day,
          start_at: D1.start_at,
          end_at: "2027-03-03T11:00:00.000Z",
          reason: "priceChanged",
        },
      ]);
      expect(waiting.next_day.day).toBe(D2.day);

      const order = await ok(sayYes(who, r.id, D1), 201);
      const agreed = await read(who, r.id);
      expect(agreed.agreed_total_millimes).toBe(order.total_millimes);
      expect(agreed.waiting).toEqual([]);
      expect(agreed.recent_days[0]).toMatchObject({
        state: "ordered",
        order_id: order.id,
        reason: null,
      });
      // a second yes, with another quote, answers the order already made
      expect((await ok(sayYes(who, r.id, D1), 201)).id).toBe(order.id);
      expect(await made(r.id)).toBe(1);

      clock = due(D2);
      await job();
      expect(await made(r.id)).toBe(2);
      expect(await smsRows()).toBe(1);
    });
  }

  it("CMD-11 R205: the SMS goes to who agreed, with the date and the link, no address, name or amount", async () => {
    const who = await world.account("individual");
    const shop = await world.account("merchant");
    await recurring(who);
    await recurring(shop);
    clock = due(D1);
    await newGrid(19000);
    await job();
    const sent: [string, string][] = [];
    await runRecurringSms(
      world.workerDb,
      { send: async (to: string, text: string) => void sent.push([to, text]) } as never,
      "https://app.gofast.example",
      now,
    );
    expect(sent.map(([to]) => to).sort()).toEqual([who.phone, shop.phone].sort());
    const text = (phone: string) => sent.find(([to]) => to === phone)![1];
    expect(text(who.phone)).toContain("https://app.gofast.example/fr/compte/commandes/recurrentes");
    expect(text(shop.phone)).toContain("https://app.gofast.example/fr/pro/commandes/recurrentes");
    expect(text(who.phone)).not.toMatch(/Rue|Destinataire|TND/);
    expect(await count("core.outbox where topic = 'sms.recurring' and processed_at is null")).toBe(
      0,
    );
  });

  it("CMD-11 R205: a yes with a stale total or an expired quote is refused and makes nothing", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    clock = due(D1);
    await newGrid(19000);
    await job();
    expect(
      await reason(sayYes(who, r.id, D1, { accepted_total_millimes: r.agreed_total_millimes })),
    ).toBe("quoteChanged");
    const detail = await read(who, r.id);
    const quote = await quoteFor(who, detail.copy, D1.start_at);
    clock += HOUR;
    const late = call(who, "POST", `/v1/recurring-orders/${r.id}/days/${D1.day}/order`, {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
    });
    expect((await ok(late, 410)).error.code).toBe("QUOTE_EXPIRED");
    expect(await made(r.id)).toBe(0);
    expect((await lastDay(who, r.id)).state).toBe("waiting");
    // past the pickup start the day is missed, without a job
    clock = Date.parse(D1.start_at);
    const after = await read(who, r.id);
    expect(after.waiting).toEqual([]);
    expect(after.recent_days[0]).toMatchObject({ state: "missed", reason: "priceChanged" });
    await ok(sayYes(who, r.id, D1), 409);
  });

  const refused = async (who: Who, r: any, why: string) => {
    clock = due(D1);
    await job();
    expect(await made(r.id)).toBe(0);
    expect((await read(who, r.id)).waiting).toMatchObject([{ day: D1.day, reason: why }]);
    expect(await smsRows()).toBe(1);
  };

  it("CMD-11 R202: a suspended customer: waiting, no order", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    await world.q(
      "update core.accounts set suspended_at = now(), suspension_reason = 'Essai' where id = $1",
      [who.id],
    );
    await refused(who, r, "accountSuspended");
  });

  it("CMD-11 R605: an unpaid return fee with cash: waiting, no order", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const r = await recurring(who, { sourceId: order.id });
    await world.q(
      "insert into core.return_charges (parcel_id, order_id, account_id, amount_millimes) select id, order_id, $2, 5000 from core.parcels where order_id = $1 limit 1",
      [order.id, who.id],
    );
    await refused(who, r, "returnFeeDue");
  });

  const contract = async (who: Who, limit: number) => {
    const company = (
      await world.q("select company_id as c from core.company_members where account_id = $1", [
        who.id,
      ])
    ).rows[0].c;
    const id = (
      await world.q(
        "insert into core.contracts (company_id, credit_limit_millimes, payment_terms_days, cod_cycle, created_by) values ($1, $2, 0, 'weekly', $3) returning id",
        [company, limit, who.id],
      )
    ).rows[0].id;
    await world.q(
      "update core.contracts set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [id, who.id],
    );
    return company as string;
  };

  it("CMD-11 R211: a merchant over the credit limit: waiting, no order", async () => {
    const who = await world.account("merchant");
    const company = await contract(who, 1_000_000);
    const r = await recurring(who, { create: { payment_mode: "account" } });
    await world.q(
      "update core.contracts set status = 'ended', ended_at = now() where company_id = $1",
      [company],
    );
    await contract(who, 1);
    await refused(who, r, "creditLimitExceeded");
  });

  it("CMD-11 R211: a merchant with a late invoice: waiting, no order", async () => {
    const who = await world.account("merchant");
    const company = await contract(who, 1_000_000);
    const r = await recurring(who, { create: { payment_mode: "account" } });
    await world.q(
      `insert into gestion.invoices (number, customer_id, company_id, issued_at, net_millimes, total_millimes, due_millimes, buyer_name, period, due_on)
         values ('FAC-2024-0000001', $1, $2, '2024-12-01T09:00:00Z', 1000, 1000, 1000, 'Societe Test', '2024-11', '2024-12-31')`,
      [who.id, company],
    );
    await refused(who, r, "invoiceOverdue");
  });

  it("CMD-11: once stopped, a day that was waiting reads skipped, with no reason", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    clock = due(D1);
    await newGrid(19000);
    await job();
    expect((await read(who, r.id)).recent_days[0]).toMatchObject({ state: "waiting" });
    const after = await ok(call(who, "POST", `/v1/recurring-orders/${r.id}/stop`));
    expect(after.waiting).toEqual([]);
    expect(after.recent_days).toMatchObject([{ day: D1.day, state: "skipped", reason: null }]);
    clock = Date.parse(D1.start_at) + 1000;
    expect((await read(who, r.id)).recent_days).toMatchObject([
      { day: D1.day, state: "skipped", reason: null },
    ]);
  });

  it("CMD-11: stop and skip make nothing; a skipped day moves to the next one", async () => {
    const who = await world.account("individual");
    const stopped = await recurring(who);
    const skipped = await recurring(who);
    const after = await ok(call(who, "POST", `/v1/recurring-orders/${stopped.id}/stop`));
    expect(after).toMatchObject({ stopped_at: new Date(BASE).toISOString(), next_day: null });
    expect(
      (await ok(call(who, "POST", `/v1/recurring-orders/${stopped.id}/stop`))).stopped_at,
    ).toBe(after.stopped_at);
    const moved = await ok(
      call(who, "POST", `/v1/recurring-orders/${skipped.id}/days/${D1.day}/skip`),
    );
    expect(moved.next_day.day).toBe(D2.day);
    expect(moved.recent_days).toMatchObject([{ day: D1.day, state: "skipped", order_id: null }]);
    const again = await ok(
      call(who, "POST", `/v1/recurring-orders/${skipped.id}/days/${D1.day}/skip`),
    );
    expect(again).toEqual(moved);
    await ok(call(who, "POST", `/v1/recurring-orders/${skipped.id}/days/2027-03-24/skip`), 404);
    await ok(call(who, "POST", `/v1/recurring-orders/${stopped.id}/days/${D1.day}/skip`), 409);
    clock = due(D1);
    await job();
    expect([await made(stopped.id), await made(skipped.id)]).toEqual([0, 0]);
    // a stopped one comes after the live ones
    expect(
      (await ok(call(who, "GET", "/v1/recurring-orders"))).items.map((x: any) => x.id),
    ).toEqual([skipped.id, stopped.id]);
  });

  for (const [what, path] of [
    ["stop", (id: string) => `/v1/recurring-orders/${id}/stop`],
    ["skip", (id: string) => `/v1/recurring-orders/${id}/days/${D1.day}/skip`],
  ] as const) {
    it(`CMD-11 R202: a ${what} that commits between the due list and the insert wins`, async () => {
      const who = await world.account("individual");
      const r = await recurring(who);
      clock = due(D1);
      await jobWhile(() => ok(call(who, "POST", path(r.id))));
      expect(await made(r.id)).toBe(0);
      expect(await smsRows()).toBe(0);
    });
  }

  it("CMD-11: the worker down past the pickup start: missed, late, the next future day", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    clock = Date.parse(D2.start_at) + HOUR;
    await job();
    await job();
    expect(await made(r.id)).toBe(0);
    const seen = await read(who, r.id);
    expect(seen.recent_days).toMatchObject([{ day: D1.day, state: "missed", reason: "late" }]);
    expect(seen.waiting).toEqual([]);
    expect(seen.next_day.day).toBe(D3.day);
    expect(await smsRows()).toBe(1);
  });

  it("CMD-11 R202: another account gets 404 on every route", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    const sourceId = r.source_order_id;
    const body = await createBody(who, sourceId);
    for (const other of [await world.account("individual"), await world.account("merchant")]) {
      const day = `/v1/recurring-orders/${r.id}/days/${D1.day}`;
      await ok(call(other, "GET", `/v1/recurring-orders/${r.id}`), 404);
      await ok(call(other, "POST", `/v1/recurring-orders/${r.id}/stop`), 404);
      await ok(call(other, "POST", `${day}/skip`), 404);
      await ok(
        call(other, "POST", `${day}/order`, {
          quote_id: body.quote_id,
          accepted_total_millimes: 1,
        }),
        404,
      );
      await ok(call(other, "POST", "/v1/recurring-orders", body), 404);
      expect((await ok(call(other, "GET", "/v1/recurring-orders"))).items).toEqual([]);
    }
    await ok(call(null, "GET", "/v1/recurring-orders"), 401);
    await ok(call(await world.account("accountant"), "GET", "/v1/recurring-orders"), 403);
    expect((await read(who, r.id)).stopped_at).toBeNull();
  });

  const colleagues = async () => {
    const who = await world.account("merchant");
    const colleague = await world.account("merchant");
    await world.q(
      "update core.company_members set company_id = (select company_id from core.company_members where account_id = $1) where account_id = $2",
      [who.id, colleague.id],
    );
    return { who, colleague };
  };
  const holder = async (id: string) =>
    (await world.q("select agreed_by from core.recurring_orders where id = $1", [id])).rows[0]
      .agreed_by;
  const senderPhones = async (id: string) =>
    (
      await world.q(
        "select sender_phone from core.orders where idempotency_scope like $1 order by pickup_slot_start",
        [`recurring:${id}:%`],
      )
    ).rows.map((x: any) => x.sender_phone);
  let changed = 0;
  /** The account proved another number since (every phone of the world is +2162077xxxx). */
  const newPhone = async (who: Who) => {
    const phone = `+2162966${String(1000 + ++changed)}`;
    await world.q(
      "update core.accounts set phone_e164 = $2, phone_verified_at = now() where id = $1",
      [who.id, phone],
    );
    return phone;
  };

  it("CMD-11 R102: a changed account phone: the next day still goes alone, with the new phone", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    const phone = await newPhone(who);
    clock = due(D1);
    await job();
    expect(await senderPhones(r.id)).toEqual([phone]);
    expect((await read(who, r.id)).waiting).toEqual([]);
    expect(await smsRows()).toBe(0);
  });

  it("CMD-11 R102: a source sent from another number is repeated with the account's phone", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    await world.q("update core.orders set sender_phone = '+21629000001' where id = $1", [order.id]);
    const r = await recurring(who, { sourceId: order.id });
    clock = due(D1);
    await job();
    expect(await senderPhones(r.id)).toEqual([who.phone]);
  });

  it("CMD-11 R102: an account with no verified phone is refused", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const body = await createBody(who, order.id);
    await world.q("update core.accounts set phone_verified_at = null where id = $1", [who.id]);
    const res = await ok(call(who, "POST", "/v1/recurring-orders", body), 422);
    expect(res.error.fields).toEqual([{ name: "sender.phone", reason: "phoneRequired" }]);
    expect(await count("core.recurring_orders where owner_account_id = $1", [who.id])).toBe(0);
  });

  it("CMD-11 R102: a colleague of the company reads and skips", async () => {
    const { who, colleague } = await colleagues();
    const r = await recurring(who);
    clock = due(D1);
    await newGrid(19000);
    await job();
    expect((await read(colleague, r.id)).waiting).toHaveLength(1);
    expect(
      (await ok(call(colleague, "GET", "/v1/recurring-orders"))).items.map((x: any) => x.id),
    ).toContain(r.id);
    await ok(call(colleague, "POST", `/v1/recurring-orders/${r.id}/days/${D1.day}/skip`));
    expect((await lastDay(who, r.id)).state).toBe("skipped");
  });

  const removeMember = (who: Who) =>
    world.q("update core.company_members set removed_at = now() where account_id = $1", [who.id]);
  const dayRows = (id: string) =>
    count("core.recurring_order_days where recurring_order_id = $1", [id]);

  it("CMD-11 R102: after the member left: holderGone, then a colleague's yes with their own phone, and the next week goes alone", async () => {
    const { who, colleague } = await colleagues();
    const r = await recurring(who);
    await removeMember(who);
    clock = due(D1);
    await job();
    expect(await made(r.id)).toBe(0);
    expect((await read(colleague, r.id)).waiting).toMatchObject([
      { day: D1.day, reason: "holderGone" },
    ]);
    const sent: string[] = [];
    await runRecurringSms(
      world.workerDb,
      { send: async (to: string) => void sent.push(to) } as never,
      "https://app.gofast.example",
      now,
    );
    expect(sent).toEqual([colleague.phone]);
    await ok(sayYes(colleague, r.id, D1), 201);
    expect(await holder(r.id)).toBe(colleague.id);
    clock = due(D2);
    await job();
    expect(await senderPhones(r.id)).toEqual([colleague.phone, colleague.phone]);
  });

  it("CMD-11 R202: the member removed between the quote and the insert: no order, then holderGone", async () => {
    const { who, colleague } = await colleagues();
    const r = await recurring(who);
    clock = due(D1);
    await jobWhile(() => removeMember(who));
    expect([await made(r.id), await dayRows(r.id), await smsRows()]).toEqual([0, 0, 0]);
    await job();
    expect((await read(colleague, r.id)).waiting).toMatchObject([{ reason: "holderGone" }]);
    expect(await made(r.id)).toBe(0);
  });

  it("CMD-11 R202: the company closed between the quote and the insert: no order, and nothing after", async () => {
    const who = await world.account("merchant");
    const r = await recurring(who);
    clock = due(D1);
    await jobWhile(() =>
      world.q(
        "update core.companies set status = 'closed' where id = (select company_id from core.company_members where account_id = $1)",
        [who.id],
      ),
    );
    await job();
    expect([await made(r.id), await dayRows(r.id), await smsRows()]).toEqual([0, 0, 0]);
  });

  it("CMD-11 R205: the agreed price changed between the quote and the insert: no order at the old one", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    clock = due(D1);
    await jobWhile(() =>
      world.q(
        "update core.recurring_orders set agreed_total_millimes = agreed_total_millimes + 1000 where id = $1",
        [r.id],
      ),
    );
    expect([await made(r.id), await dayRows(r.id), await smsRows()]).toEqual([0, 0, 0]);
    await job();
    expect((await read(who, r.id)).waiting).toMatchObject([{ reason: "priceChanged" }]);
    expect(await made(r.id)).toBe(0);
  });

  it("CMD-11 R205: a quote with a promo code is refused at creation and at a yes", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const author = await world.account("operations");
    const approver = await world.account("management");
    // born a draft, then approved by another person
    const code = (
      await world.q(
        `insert into core.promo_codes (code, kind, percent, max_discount_millimes, starts_on, ends_on, max_uses, max_uses_per_customer, created_by)
           values ('RECUR-TEST', 'percent', 10, 50000, '2027-01-01', '2027-12-31', 100, 100, $1) returning id`,
        [author.id],
      )
    ).rows[0].id;
    await world.q(
      "update core.promo_codes set status = 'approved', approved_by = $2, approved_at = now() where id = $1",
      [code, approver.id],
    );
    const c = await ok(call(who, "GET", `/v1/orders/${order.id}/copy`));
    const promoQuote = async () => {
      const q = await quoteFor(who, c, D1.start_at, "RECUR-TEST");
      return { quote_id: q.id, accepted_total_millimes: q.total_millimes };
    };
    const refusal = async (res: ReturnType<typeof call>) => (await ok(res, 422)).error.fields;
    const notRepeatable = [{ name: "promo_code", reason: "notRepeatable" }];
    const body = await createBody(who, order.id);
    expect(
      await refusal(
        call(who, "POST", "/v1/recurring-orders", { ...body, ...(await promoQuote()) }),
      ),
    ).toEqual(notRepeatable);
    const r = await ok(call(who, "POST", "/v1/recurring-orders", body), 201);
    clock = due(D1);
    await newGrid(19000);
    await job();
    expect(
      await refusal(
        call(who, "POST", `/v1/recurring-orders/${r.id}/days/${D1.day}/order`, await promoQuote()),
      ),
    ).toEqual(notRepeatable);
    expect(await made(r.id)).toBe(0);
  });

  it("CMD-11 R205: the reads give the agreed fees, and a yes replaces them", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    const fees = (await quoteFor(who, (await read(who, r.id)).copy, D1.start_at)).announced_fees;
    expect(r.agreed_fees).toEqual(fees);
    clock = due(D1);
    await world.q("update core.pricing_settings set retry_fee_millimes = retry_fee_millimes + 500");
    await job();
    expect((await read(who, r.id)).agreed_fees).toEqual(fees);
    await ok(sayYes(who, r.id, D1), 201);
    expect((await read(who, r.id)).agreed_fees).toEqual({
      ...fees,
      retry_fee_millimes: fees.retry_fee_millimes + 500,
    });
  });

  it("CMD-11 R607: a yes to a cash on delivery day accepts the freight again", async () => {
    const who = await world.account("individual");
    const r = await recurring(who, {
      create: { payment_mode: "cashDelivery", freight_payer_accepted: true },
    });
    clock = due(D1);
    await newGrid(19000);
    await job();
    expect((await ok(sayYes(who, r.id, D1), 422)).error.fields[0].name).toBe(
      "freight_payer_accepted",
    );
    expect(await made(r.id)).toBe(0);
    await ok(sayYes(who, r.id, D1, { freight_payer_accepted: true }), 201);
  });

  it("CMD-11 R202: the same order, days and window twice is alreadyActive; two at once make one; a stop frees it", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const body = await createBody(who, order.id);
    const post = (b: unknown) => call(who, "POST", "/v1/recurring-orders", b);
    const both = await Promise.all([post(body), post(body)]);
    expect(both.map((x) => x.statusCode).sort()).toEqual([201, 422]);
    const taken = [{ name: "recurring_orders", reason: "alreadyActive" }];
    expect(both.find((x) => x.statusCode === 422)!.json().error.fields).toEqual(taken);
    expect((await ok(post(body), 422)).error.fields).toEqual(taken);
    // another window or other days are another one
    await ok(post({ ...body, pickup_end: "13:00" }), 201);
    await ok(post({ ...body, weekdays: [3, 5] }), 201);
    const first = both.find((x) => x.statusCode === 201)!.json().id as string;
    await ok(call(who, "POST", `/v1/recurring-orders/${first}/stop`));
    await ok(post(body), 201);
  });

  it("CMD-11: a closed account has nothing due", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    await world.q(
      "update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, phone_verified_at = null where id = $1",
      [who.id],
    );
    clock = due(D1);
    await job();
    expect(await made(r.id)).toBe(0);
    expect(await count("core.recurring_order_days where recurring_order_id = $1", [r.id])).toBe(0);
    expect(await smsRows()).toBe(0);
  });

  it("CMD-11: a database error on one does not stop another, and writes nothing", async () => {
    const broken = await world.account("individual");
    const fine = await world.account("individual");
    const a = await recurring(broken);
    const b = await recurring(fine);
    await world.q(`create function core.test_break() returns trigger language plpgsql as
      $$ begin if new.owner_account_id = '${broken.id}' then raise exception 'broken for the test'; end if; return new; end $$`);
    await world.q(
      "create trigger test_break before insert on core.orders for each row execute function core.test_break()",
    );
    try {
      clock = due(D1);
      await job();
      expect([await made(a.id), await made(b.id)]).toEqual([0, 1]);
      expect(await count("core.recurring_order_days where recurring_order_id = $1", [a.id])).toBe(
        0,
      );
      expect(await smsRows()).toBe(0);
    } finally {
      await world.q("drop trigger test_break on core.orders");
      await world.q("drop function core.test_break()");
    }
    await job();
    expect(await made(a.id)).toBe(1);
  });

  it("SEC3 R104 CMD-11: COD without an approved contract: no recurring order is made; one made before waits and says why, then the yes passes", async () => {
    const who = await world.account("merchant");
    const cod = (b: any) => (b.parcel.cod_millimes = [40000, 0]);
    await contract(who, 0);
    const r = await recurring(who, { source: cod });
    const next = await createBody(who, (await source(who, cod)).id);
    await world.q(
      "update core.contracts set status = 'ended', ended_at = now() where created_by = $1",
      [who.id],
    );
    expect(await reason(call(who, "POST", "/v1/recurring-orders", next))).toBe("contractRequired");
    await refused(who, r, "contractRequired");
    expect(await reason(sayYes(who, r.id, D1))).toBe("contractRequired");
    await contract(who, 0);
    await ok(sayYes(who, r.id, D1), 201);
    expect(await made(r.id)).toBe(1);
  });

  it("SEC3 CMD-11: a recurring order takes a place among the orders that wait: past them, its day waits", async () => {
    const who = await world.account("merchant");
    // finished but not delivered: the account is still not known
    const order = await source(who, () => {}, "returned");
    for (let i = 0; i < 3; i += 1) await source(who, () => {}, "received");
    await world.q("update core.orders set status = 'received' where created_by = $1 and id <> $2", [
      who.id,
      order.id,
    ]);
    useRealCaps();
    onTestFinished(liftCaps);
    // setting one up places no order: the caps are asked when an order is placed
    const r = await recurring(who, { sourceId: order.id });
    await refused(who, r, "tooManyUnconfirmed");
  });

  it("CMD-11 PRO-04: a merchant's COD per parcel is repeated", async () => {
    const who = await world.account("merchant");
    await contract(who, 0);
    const r = await recurring(who, { source: (b) => (b.parcel.cod_millimes = [40000, 0]) });
    expect((await read(who, r.id)).copy.parcel.cod_millimes).toEqual([40000, 0]);
    clock = due(D1);
    await job();
    const cod = await world.q(
      "select p.cod_millimes::int as c from core.parcels p join core.orders o on o.id = p.order_id where o.idempotency_scope = $1 order by p.position",
      [`recurring:${r.id}:${D1.day}`],
    );
    expect(cod.rows.map((x: any) => x.c)).toEqual([40000, 0]);
  });

  it("CMD-11 SUI-03: a landmark the recipient corrected never appears in the detail", async () => {
    const who = await world.account("individual");
    const order = await source(who, () => {}, "received");
    const token = "e".repeat(64);
    await world.q(
      "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', now() + interval '1 day')",
      [order.id, token],
    );
    await world.q(
      "select core.recipient_link_apply($1, now(), null, 'Code de porte 9999', null, null, null)",
      [token],
    );
    await world.q("update core.orders set status = 'delivered' where id = $1", [order.id]);
    const r = await recurring(who, { sourceId: order.id });
    const detail = await read(who, r.id);
    expect(detail.copy.recipient.address.landmark).toBe("");
    expect(JSON.stringify(detail)).not.toContain("Code de porte");
  });

  it("CMD-11: a source not finished, Programmée, more than 20, bad weekdays or an end before the start are refused", async () => {
    const who = await world.account("individual");
    const open = await source(who, () => {}, "received");
    const post = (body: unknown) => call(who, "POST", "/v1/recurring-orders", body);
    expect(await reason(post(await createBody(who, open.id)))).toBe("notFinished");

    const order = await source(who);
    const body = await createBody(who, order.id);
    for (const weekdays of [[], [0], [8], [3, 3]]) await ok(post({ ...body, weekdays }), 400);
    expect(await reason(post({ ...body, pickup_end: "10:00" }))).toBe("slotInvalid");
    expect(await reason(post({ ...body, pickup_end: "09:00" }))).toBe("slotInvalid");
    expect(await reason(post({ ...body, accepted_total_millimes: 1 }))).toBe("quoteChanged");
    // the quote is for another pickup start than the first day
    expect(await reason(post({ ...body, pickup_start: "11:00", pickup_end: "13:00" }))).toBe(
      "quoteChanged",
    );

    await world.q(
      "update core.orders set service = 'scheduled', delivery_slot_start = pickup_slot_start + interval '1 day', delivery_slot_end = pickup_slot_end + interval '1 day' where id = $1",
      [order.id],
    );
    expect(await reason(post(body))).toBe("notRepeatable");
    await world.q(
      "update core.orders set service = 'standard', delivery_slot_start = null, delivery_slot_end = null where id = $1",
      [order.id],
    );

    // each with its own window: the same one twice is `alreadyActive`
    const ending = async (minute: number) => ({
      ...(await createBody(who, order.id)),
      pickup_end: `12:${String(minute).padStart(2, "0")}`,
    });
    for (let i = 0; i < 19; i++) await ok(post(await ending(i)), 201);
    const two = await Promise.all([post(await ending(19)), post(await ending(20))]);
    expect(two.map((x) => x.statusCode).sort()).toEqual([201, 422]);
    expect(two.find((x) => x.statusCode === 422)!.json().error.fields[0]).toEqual({
      name: "recurring_orders",
      reason: "tooMany",
    });
    expect(await count("core.recurring_orders where owner_account_id = $1", [who.id])).toBe(20);
  }, 60_000);
});

describe("CMD-11 BO-10 DR03: staff read a customer's recurring orders, read only", () => {
  const DR03 = ["agent", "operations", "logistics", "customer_service", "admin"] as const;
  const companyOf = async (who: Who) =>
    (
      await world.q("select company_id as c from core.company_members where account_id = $1", [
        who.id,
      ])
    ).rows[0].c as string;
  const listOf = (who: Who | null, recordId?: string) =>
    call(who, "GET", `/v1/recurring-orders${recordId ? `?customer_record_id=${recordId}` : ""}`);
  const idsOf = async (who: Who, recordId?: string) =>
    (await ok(listOf(who, recordId))).items.map((x: any) => x.id);

  it("DR03: each role reads an individual's and a company's by customer_record_id", async () => {
    const who = await world.account("individual");
    const shop = await world.account("merchant");
    const mine = await recurring(who);
    const theirs = await recurring(shop);
    const company = await companyOf(shop);
    for (const role of DR03) {
      const staff = await world.account(role);
      expect((await ok(listOf(staff, who.id))).items, role).toEqual([mine]);
      expect((await ok(listOf(staff, company))).items, role).toEqual([theirs]);
      // an unknown id, and a merchant's account id (the record of a company is the company)
      expect(await idsOf(staff, randomUUID()), role).toEqual([]);
      expect(await idsOf(staff, shop.id), role).toEqual([]);
    }
  });

  it("DR02 DR03: management, accountant and cashier get 403 (the driver: rights matrix), no session 401", async () => {
    const who = await world.account("individual");
    await recurring(who);
    for (const role of ["management", "accountant", "cashier"])
      await ok(listOf(await world.account(role), who.id), 403);
    await ok(listOf(null, who.id), 401);
  });

  it("DR03: staff must name the customer, a customer cannot", async () => {
    const who = await world.account("individual");
    const shop = await world.account("merchant");
    const fields = async (res: ReturnType<typeof call>) => (await ok(res, 400)).error.fields;
    expect(await fields(listOf(await world.account("agent")))).toEqual([
      { name: "customer_record_id", reason: "required" },
    ]);
    for (const [caller, id] of [
      [who, who.id],
      [shop, await companyOf(shop)],
    ] as const)
      expect(await fields(listOf(caller, id))).toEqual([
        { name: "customer_record_id", reason: "staffOnly" },
      ]);
  });

  it("R202: a customer still sees only their own", async () => {
    const [a, b] = [await world.account("individual"), await world.account("individual")];
    const [c, d] = [await world.account("merchant"), await world.account("merchant")];
    for (const who of [a, b, c, d]) {
      const made = await recurring(who);
      expect(await idsOf(who)).toEqual([made.id]);
    }
    for (const who of [a, b, c, d]) expect(await idsOf(who)).toHaveLength(1);
  });

  it("DR02 DR14: who does not confirm orders reads paymentRefused for debts, credit and contract", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    const reasons = [
      "returnFeeDue",
      "invoiceOverdue",
      "creditLimitExceeded",
      "contractRequired",
      "accountSuspended",
    ];
    for (const [i, why] of reasons.entries()) {
      // the Wednesdays after D1
      const startAt = new Date(Date.parse(D1.start_at) + (i + 1) * 7 * 24 * HOUR).toISOString();
      await world.q(
        `insert into core.recurring_order_days (recurring_order_id, day, start_at, end_at, state, reason, created_at)
           values ($1, $2, $3, $3::timestamptz + interval '2 hours', 'waiting', $4, $3)`,
        [r.id, startAt.slice(0, 10), startAt, why],
      );
    }
    const read = async (staff: Who) => {
      const item = (await ok(listOf(staff, who.id))).items[0];
      return {
        waiting: item.waiting.map((d: any) => d.reason),
        recent: item.recent_days.map((d: any) => d.reason).reverse(),
      };
    };
    const masked = [...Array<string>(4).fill("paymentRefused"), "accountSuspended"];
    for (const role of DR03) {
      const expected = ["logistics", "customer_service"].includes(role) ? masked : reasons;
      expect(await read(await world.account(role)), role).toEqual({
        waiting: expected,
        recent: expected,
      });
    }
    const own = (await ok(call(who, "GET", "/v1/recurring-orders"))).items[0];
    expect(own.waiting.map((d: any) => d.reason)).toEqual(reasons);
  });

  it("DR03: staff read, create, stop, skip and order nothing else", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const r = await recurring(who, { sourceId: order.id });
    const body = await createBody(who, order.id);
    const day = `/v1/recurring-orders/${r.id}/days/${D1.day}`;
    for (const role of DR03) {
      const staff = await world.account(role);
      await ok(call(staff, "GET", `/v1/recurring-orders/${r.id}`), 403);
      await ok(call(staff, "POST", "/v1/recurring-orders", body), 403);
      await ok(call(staff, "POST", `/v1/recurring-orders/${r.id}/stop`), 403);
      await ok(call(staff, "POST", `${day}/skip`), 403);
      await ok(
        call(staff, "POST", `${day}/order`, {
          quote_id: body.quote_id,
          accepted_total_millimes: 1,
        }),
        403,
      );
    }
    expect((await read(who, r.id)).stopped_at).toBeNull();
    expect((await read(who, r.id)).recent_days).toEqual([]);
  });

  const staffBlockOf = async (staff: Who, orderId: string) =>
    (await ok(call(staff, "GET", `/v1/orders/${orderId}`))).staff;

  it("BO-10: the order the worker placed is marked, the source order is not, the owner gets no staff block", async () => {
    const who = await world.account("individual");
    const order = await source(who);
    const r = await recurring(who, { sourceId: order.id });
    clock = due(D1);
    await job();
    const placed = (await read(who, r.id)).recent_days[0].order_id as string;
    for (const role of DR03) {
      const staff = await world.account(role);
      expect((await staffBlockOf(staff, placed)).recurring_order, role).toEqual({
        id: r.id,
        customer_record_id: who.id,
      });
      expect((await staffBlockOf(staff, order.id)).recurring_order, role).toBeNull();
    }
    expect((await ok(call(who, "GET", `/v1/orders/${placed}`))).staff).toBeNull();
  });

  it("BO-10: an order placed after the customer's yes is marked with the company", async () => {
    const shop = await world.account("merchant");
    const r = await recurring(shop);
    clock = due(D1);
    await newGrid(19000);
    await job();
    const order = await ok(sayYes(shop, r.id, D1), 201);
    expect((await staffBlockOf(await world.account("agent"), order.id)).recurring_order).toEqual({
      id: r.id,
      customer_record_id: await companyOf(shop),
    });
  });

  it("DR03: in the database too, a staff role writes and locks nothing", async () => {
    const who = await world.account("individual");
    const r = await recurring(who);
    await world.q(
      `insert into core.recurring_order_days (recurring_order_id, day, start_at, end_at, state, reason, created_at)
         values ($1, $2, $3, $3::timestamptz + interval '2 hours', 'waiting', 'priceChanged', $3)`,
      [r.id, D1.day, D1.start_at],
    );
    const actor = (w: Who, role: string) =>
      ({ userId: w.id, accountId: w.id, role }) as unknown as Actor;
    const rows = async () =>
      (
        await world.q(
          `select to_jsonb(o) as o, (select jsonb_agg(to_jsonb(d) order by d.day) from core.recurring_order_days d
                                      where d.recurring_order_id = o.id) as days,
                  (select count(*) from core.recurring_orders) as n
             from core.recurring_orders o where o.id = $1`,
          [r.id],
        )
      ).rows;
    // each one succeeds for the owner, so a refusal is due to the role
    const insertOrder = (
      by: string,
    ) => sql`insert into core.recurring_orders (owner_account_id, source_order_id, weekdays, pickup_start,
        pickup_end, payment_mode, freight_payer_accepted, agreed_total_millimes, agreed_retry_fee_millimes, agreed_return_fee_millimes,
        agreed_travel_fee_millimes, agreed_by, agreed_at, next_day, next_start_at, created_at)
      values (${who.id}::uuid, ${r.source_order_id}::uuid, array[5]::smallint[], '10:00', '12:00', 'cashPickup', false, 1, 1, 1, 1,
        ${by}::uuid, now(), '2027-03-05', '2027-03-05T09:00:00Z', now())`;
    const insertDay = sql`insert into core.recurring_order_days (recurring_order_id, day, start_at, end_at, state, created_at)
      values (${r.id}::uuid, ${D2.day}::date, ${D2.start_at}::timestamptz, ${D2.start_at}::timestamptz, 'skipped', now())`;
    const updates: SQL[] = [
      sql`update core.recurring_orders set stopped_at = now() where id = ${r.id}::uuid`,
      sql`update core.recurring_order_days set state = 'skipped', reason = null where recurring_order_id = ${r.id}::uuid`,
    ];
    const locks: SQL[] = [
      sql`select 1 from core.recurring_orders where id = ${r.id}::uuid for update`,
      sql`select 1 from core.recurring_order_days where recurring_order_id = ${r.id}::uuid for update`,
    ];
    const count = (a: Actor, q: SQL) =>
      world.appDb.withActor(a, async (tx: Tx) => (await tx.execute(q)).rowCount);
    const before = await rows();

    for (const role of DR03) {
      const staff = await world.account(role);
      const a = actor(staff, role);
      // the role does read them
      expect(
        await count(a, sql`select 1 from core.recurring_orders where id = ${r.id}::uuid`),
      ).toBe(1);
      await expectDbError(count(a, insertOrder(staff.id)), /row-level security/);
      await expectDbError(count(a, insertDay), /row-level security/);
      for (const q of [...updates, ...locks]) expect(await count(a, q), role).toBe(0);
      for (const table of [sql`core.recurring_orders`, sql`core.recurring_order_days`])
        await expectDbError(count(a, sql`delete from ${table}`), /permission denied/);
    }
    expect(await rows()).toEqual(before);

    const owner = actor(who, "individual");
    const changed: (number | null)[] = [];
    for (const q of [insertOrder(who.id), insertDay, ...updates, ...locks])
      changed.push(await count(owner, q));
    // one recurring order, and by then its two days
    expect(changed).toEqual([1, 1, 1, 2, 1, 2]);
  });
});
