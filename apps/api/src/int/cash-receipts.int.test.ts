/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// LIV-08 "reçu au client" (0166): the receipts of the cash the driver entered, for the sender (getOrderCashReceipts) and for the recipient on
// their link (RecipientLink.cash_receipts), through the real routes. Fake names, fake phones.

const GOOD = "4821";
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ files: new MemoryFileStore() });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type D = { id: string; bearer: string; device: string };
type Res = { statusCode: number; headers: Record<string, string>; body: string; json: () => any };

let ip = 0;
const get = (url: string, headers: Record<string, string> = {}) =>
  env.app.inject({
    method: "GET",
    url,
    remoteAddress: `10.65.0.${(ip += 1) % 250}`,
    headers,
  }) as unknown as Promise<Res>;
const asSession = (s: { cookie: string }) => ({ cookie: `session=${s.cookie}`, origin: ORIGIN });
const receipts = (s: { cookie: string }, order: string) =>
  get(`/v1/orders/${order}/cash-receipts`, asSession(s));

const enter = async (d: D, mission: string, body: unknown) => {
  const res = await env.app.inject({
    method: "POST",
    url: `/v1/missions/${mission}/cash`,
    remoteAddress: "127.0.0.1",
    payload: body as object,
    headers: { authorization: `Bearer ${d.bearer}`, "idempotency-key": randomUUID() },
  });
  expect(res.statusCode).toBe(200);
};

/** The session of the sender of an order: the individual account, or a member of the merchant's company. */
async function sender(order: string) {
  const o = await env.one(
    "select owner_account_id, owner_company_id from core.orders where id = $1",
    [order],
  );
  if (o.owner_account_id) return env.session(o.owner_account_id);
  return member(o.owner_company_id);
}
async function member(company: string) {
  const { id } = await env.one(
    "insert into core.accounts (kind, role, full_name) values ('merchant', 'merchant', 'Membre Test') returning id",
  );
  await env.q(
    "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'admin')",
    [company, id],
  );
  return env.session(id, false);
}

async function link(order: string, expiresMs = 24 * 3_600_000) {
  const token = randomBytes(16).toString("base64url");
  await env.q(
    "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)",
    [order, createHash("sha256").update(token).digest("hex"), env.iso(expiresMs)],
  );
  return token;
}
const openLink = (token: string) => get(`/v1/recipient-links/${token}`);
const linkReceipts = async (token: string) => {
  const res = await openLink(token);
  expect(res.statusCode).toBe(200);
  return res.json().cash_receipts;
};

async function handOver(d: D, parcels: string[], extra: Record<string, unknown> = {}) {
  for (const p of parcels) await env.setCode(p, GOOD);
  for (const p of parcels)
    expect((await env.proof(d, p, env.proofBody(GOOD, extra))).statusCode).toBe(200);
}

/** A finished delivery whose recipient pays the freight `total` (and one COD per parcel for a merchant) in cash. */
async function delivered(total: number, o: { merchant?: boolean; cods?: number[] } = {}) {
  const d: D = await env.driver();
  const cods = o.cods ?? [0];
  const m = await env.arrivedWithCodes(d, cods.length, { merchant: o.merchant, cods });
  await env.q(
    "update core.orders set payment_mode = 'cashDelivery', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  await handOver(d, m.parcels);
  return { d, ...m };
}

/** A finished pickup whose sender paid the freight `total` in cash; the delivery mission is then proposed to the same driver. */
async function pickedUp(total: number, o: { merchant?: boolean; cods?: number[] } = {}) {
  const d: D = await env.driver();
  const cods = o.cods ?? [0];
  const m = await env.delivery(d.id, {
    n: cods.length,
    merchant: o.merchant,
    cods,
    orderStatus: "assigned",
    parcelStatus: "to_collect",
    missionStatus: "arrived",
  });
  await env.q("update core.missions set kind = 'pickup' where id = $1", [m.mission]);
  await env.q(
    "update core.orders set payment_mode = 'cashPickup', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  const barcodes = (
    await env.q("select barcode from core.parcels where order_id = $1 order by position", [m.order])
  ).rows.map((r) => r.barcode as string);
  expect((await env.event(d, m.mission, { type: "pickedUp", parcels: barcodes })).statusCode).toBe(
    200,
  );
  return { d, ...m };
}

const amountDue = async (token: string) =>
  (await openLink(token)).json().amount_due_millimes as number;

const staffPost = async (role: string, url: string, payload: object, status = 200) => {
  const res = (await env.app.inject({
    method: "POST",
    url,
    remoteAddress: "10.65.1.1",
    payload,
    headers: { ...asSession(await env.staff(role)), "idempotency-key": randomUUID() },
  })) as unknown as Res;
  expect(res.statusCode, res.body).toBe(status);
  return res;
};

/**
 * Two parcels, the freight paid by the recipient at the door: parcel 1 handed over, parcel 2 failed, so the mission is finished and its cash is
 * not entered yet.
 */
async function partly(total: number, o: { merchant?: boolean; cods: number[] }) {
  const d: D = await env.driver();
  const m = await env.arrivedWithCodes(d, 2, o);
  await env.q(
    "update core.orders set payment_mode = 'cashDelivery', freight_payer = 'recipient', total_millimes = $2 where id = $1",
    [m.order, total],
  );
  const [first, second] = m.parcels as [string, string];
  await handOver(d, [first]);
  const token = await link(m.order, 72 * 3_600_000);
  const before = await amountDue(token);
  const failed = await env.event(d, m.mission, {
    type: "deliveryFailed",
    parcels: [
      {
        parcel_id: second,
        reason_code: "recipientAbsent",
        photo_id: await env.photo(d.id, m.mission),
        offline_failed_attempts: 0,
      },
    ],
  });
  expect(failed.statusCode).toBe(200);
  return { d, ...m, second, token, before };
}

const finishedAt = async (mission: string) =>
  (
    await env.one("select finished_at from core.missions where id = $1", [mission])
  ).finished_at.toISOString() as string;

describe("LIV-08 getOrderCashReceipts and RecipientLink.cash_receipts", () => {
  it("LIV-08 nothing before the driver enters the cash, though the mission is finished", async () => {
    const m = await delivered(12000);
    const res = await receipts(await sender(m.order), m.order);
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json()).toEqual({ items: [] });
    expect(await linkReceipts(await link(m.order))).toEqual([]);
  });

  it("LIV-08 a COD delivery entered as expected: amount, split and time, for the sender and on the link", async () => {
    const m = await delivered(12000, { merchant: true, cods: [30000, 20000] });
    await enter(m.d, m.mission, { collected_millimes: null });
    const item = {
      paid_by: "recipient",
      amount_millimes: 62000,
      freight_millimes: 12000,
      cod_millimes: 50000,
      paid_at: await finishedAt(m.mission),
    };
    const res = await receipts(await sender(m.order), m.order);
    expect(res.json()).toEqual({ items: [item] });
    const token = await link(m.order);
    expect(await linkReceipts(token)).toEqual([item]);
    // neither the driver, the expected amount nor the reason
    for (const body of [res.body, JSON.stringify(await linkReceipts(token))])
      for (const hidden of ["driver", "expected", "reason", "Karim", m.d.id])
        expect(body).not.toContain(hidden);
  });

  it("LIV-08 after a paidLess entry the receipt has the real amount", async () => {
    const m = await delivered(12000, { merchant: true, cods: [30000] });
    await enter(m.d, m.mission, { collected_millimes: 20000, reason: "paidLess" });
    const res = await receipts(await sender(m.order), m.order);
    expect(res.json().items).toEqual([
      expect.objectContaining({
        amount_millimes: 20000,
        freight_millimes: 12000,
        cod_millimes: 8000,
      }),
    ]);
    expect(res.body).not.toContain("paidLess");
    // as a whole value: a random id or a time can hold these digits
    expect(res.body).not.toMatch(/(?<![\w.-])42000(?![\w.-])/);
  });

  it("LIV-08 the cash of a pickup is read by the sender and is absent from the recipient link", async () => {
    const m = await pickedUp(9000);
    await enter(m.d, m.mission, { collected_millimes: null });
    const res = await receipts(await sender(m.order), m.order);
    expect(res.json().items).toEqual([
      {
        paid_by: "sender",
        amount_millimes: 9000,
        freight_millimes: 9000,
        cod_millimes: 0,
        paid_at: await finishedAt(m.mission),
      },
    ]);
    expect(await linkReceipts(await link(m.order))).toEqual([]);
  });

  it("LIV-08 pickup and delivery cash of one order: two receipts oldest first, the link has the delivery one only", async () => {
    const m = await pickedUp(9000, { merchant: true, cods: [30000] });
    await enter(m.d, m.mission, { collected_millimes: null });
    const { id: delivery } = await env.one(
      "select id from core.missions where order_id = $1 and kind = 'delivery'",
      [m.order],
    );
    expect((await env.accept(m.d, delivery)).statusCode).toBe(200);
    env.clock.now += 30 * 60_000;
    expect((await env.event(m.d, delivery, { type: "arrived" })).statusCode).toBe(200);
    await handOver(m.d, m.parcels);
    await enter(m.d, delivery, { collected_millimes: null });
    const items = (await receipts(await sender(m.order), m.order)).json().items;
    expect(items.map((r: any) => [r.paid_by, r.freight_millimes, r.cod_millimes])).toEqual([
      ["sender", 9000, 0],
      ["recipient", 0, 30000],
    ]);
    expect(Date.parse(items[0].paid_at)).toBeLessThan(Date.parse(items[1].paid_at));
    expect(await linkReceipts(await link(m.order))).toEqual([items[1]]);
  });

  it("LIV-08 LIV-10 an offline finish: paid_at is the time of the finish, not of the entry", async () => {
    const d = await env.driver();
    const m = await env.arrivedWithCodes(d, 1, {});
    await env.q(
      "update core.orders set payment_mode = 'cashDelivery', total_millimes = 7000 where id = $1",
      [m.order],
    );
    env.clock.now += 2 * 3_600_000;
    const at = env.iso(-3_600_000);
    await handOver(d, m.parcels, { occurred_at: at, proof: { checked_offline: true } });
    env.clock.now += 3_600_000;
    await enter(d, m.mission, { collected_millimes: null });
    const res = await receipts(await sender(m.order), m.order);
    expect(res.json().items).toEqual([expect.objectContaining({ paid_at: at })]);
  });

  it("LIV-08 EX06 another individual or another company gets the 404 of an unknown order, staff and the driver 403, no session 401", async () => {
    const individual = await delivered(5000);
    const merchant = await delivered(5000, { merchant: true, cods: [1000] });
    const other = await delivered(6000, { merchant: true, cods: [2000] });
    for (const m of [individual, merchant, other])
      await enter(m.d, m.mission, { collected_millimes: null });
    const [individualS, merchantS, otherS] = [
      await sender(individual.order),
      await sender(merchant.order),
      await sender(other.order),
    ];
    for (const [s, own] of [
      [merchantS, merchant],
      [otherS, other],
    ] as const)
      expect((await receipts(s, own.order)).json().items).toHaveLength(1);
    const unknown = await receipts(individualS, randomUUID());
    expect(unknown.statusCode).toBe(404);
    for (const [s, order] of [
      [individualS, merchant.order],
      [merchantS, individual.order],
      [merchantS, other.order],
      [otherS, merchant.order],
    ] as const) {
      const res = await receipts(s, order);
      expect(res.statusCode).toBe(404);
      expect({ ...res.json().error, trace_id: 0 }).toEqual({
        ...unknown.json().error,
        trace_id: 0,
      });
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    for (const role of ["agent", "operations", "logistics", "accountant", "cashier", "admin"]) {
      const res = await receipts(await env.staff(role), individual.order);
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    const driverWeb = await env.session(individual.d.id, false, {
      deviceId: individual.d.device,
      bearer: false,
    });
    expect((await receipts(driverWeb, individual.order)).statusCode).toBe(403);
    const bearer = await get(`/v1/orders/${individual.order}/cash-receipts`, {
      authorization: `Bearer ${individual.d.bearer}`,
    });
    expect([401, 403]).toContain(bearer.statusCode);
    expect((await get(`/v1/orders/${individual.order}/cash-receipts`)).statusCode).toBe(401);
  });

  it("LIV-08 R406 a dead link gives nothing: expired, or the order ended over 24 h ago", async () => {
    const m = await delivered(5000);
    await enter(m.d, m.mission, { collected_millimes: null });
    const expired = await link(m.order, -1000);
    expect((await openLink(expired)).statusCode).toBe(404);
    const live = await link(m.order, 72 * 3_600_000);
    expect(await linkReceipts(live)).toHaveLength(1);
    await env.q("update core.orders set ended_at = $2 where id = $1", [
      m.order,
      env.iso(-25 * 3_600_000),
    ]);
    const res = await openLink(live);
    expect(res.statusCode).toBe(404);
    // as a whole value: a random id or a time can hold these digits
    expect(res.body).not.toMatch(/(?<![\w.-])5000(?![\w.-])/);
    for (const token of [expired, live])
      expect(
        (
          await env.one("select gestion.recipient_cash_receipts($1, $2::timestamptz) as r", [
            createHash("sha256").update(token).digest("hex"),
            env.iso(),
          ])
        ).r,
      ).toBeNull();
  });

  it("LIV-08 R405 neither the public tracking nor getOrder has a receipt", async () => {
    const m = await delivered(5000);
    await enter(m.d, m.mission, { collected_millimes: null });
    // getOrder needs the pickup window every real order has (RV-28)
    const { tracking_number } = await env.one(
      "update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1 returning tracking_number",
      [m.order, env.iso(), env.iso(3_600_000)],
    );
    for (const res of [
      await get(`/v1/tracking/${tracking_number}`),
      await get(`/v1/orders/${m.order}`, asSession(await sender(m.order))),
    ]) {
      expect(res.statusCode).toBe(200);
      expect(res.body).not.toContain("cash_receipts");
      expect(res.body).not.toContain("paid_at");
    }
  });

  it("LIV-08 R607 a partly delivered order: the freight already collected is not asked again on the link", async () => {
    const m = await partly(12000, { cods: [0, 0] });
    expect(m.before).toBe(12000);
    expect(await amountDue(m.token)).toBe(0);
    await enter(m.d, m.mission, { collected_millimes: null });
    expect(await amountDue(m.token)).toBe(0);
    expect(await linkReceipts(m.token)).toEqual([
      expect.objectContaining({ amount_millimes: 12000, freight_millimes: 12000, cod_millimes: 0 }),
    ]);
  });

  it("LIV-08 R607 with a COD per parcel: the COD of parcel 2 alone stays due, and its second delivery gives a second receipt", async () => {
    const m = await partly(12000, { merchant: true, cods: [30000, 20000] });
    expect(m.before).toBe(32000);
    expect(await amountDue(m.token)).toBe(20000);
    await enter(m.d, m.mission, { collected_millimes: null });
    expect(await amountDue(m.token)).toBe(20000);
    const first = { freight_millimes: 12000, cod_millimes: 30000, amount_millimes: 42000 };
    expect(await linkReceipts(m.token)).toEqual([expect.objectContaining(first)]);

    await staffPost("operations", `/v1/parcels/${m.second}/retry`, { from: "delivery_failed" });
    const next: D = await env.driver();
    await readyDriver(env.q, next.id, { seen: env.iso() });
    const assigned = await staffPost(
      "logistics",
      "/v1/dispatch/assignments",
      { order_id: m.order, driver_id: next.id },
      201,
    );
    const mission = assigned.json().mission_id as string;
    expect((await env.accept(next, mission)).statusCode).toBe(200);
    env.clock.now += 10 * 60_000;
    expect((await env.event(next, mission, { type: "arrived" })).statusCode).toBe(200);
    await handOver(next, [m.second]);
    await enter(next, mission, { collected_millimes: null });
    expect(await amountDue(m.token)).toBe(0);
    expect(await linkReceipts(m.token)).toEqual([
      expect.objectContaining(first),
      expect.objectContaining({
        amount_millimes: 20000,
        freight_millimes: 0,
        cod_millimes: 20000,
      }),
    ]);
  });

  it("LIV-08 the app role cannot run the internal reader gestion.cash_receipts_paid", async () => {
    const r = await env.one(
      `select has_function_privilege('fastgo_app', 'gestion.cash_receipts_paid(uuid, boolean)', 'execute') as app,
              has_function_privilege('fastgo_app', 'gestion.order_cash_receipts(uuid)', 'execute') as own,
              has_function_privilege('fastgo_app', 'gestion.recipient_cash_receipts(text, timestamptz)', 'execute') as link`,
    );
    expect(r).toEqual({ app: false, own: true, link: true });
    // core.order_freight_recorded: for core.recipient_link_view alone
    const f = await env.one(
      `select has_function_privilege('fastgo_app', 'core.order_freight_recorded(uuid)', 'execute') as app,
              has_function_privilege('fastgo_public_reader', 'core.order_freight_recorded(uuid)', 'execute') as reader`,
    );
    expect(f).toEqual({ app: false, reader: true });
  });
});
