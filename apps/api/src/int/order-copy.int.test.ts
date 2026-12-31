/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { approveContract } from "./approve-contract.ts";
import { startOrderWorld, type OrderWorld, type Who } from "./order-mail-setup.ts";
import { addPriceList } from "./price-grid.ts";

// CMD-11: GET /v1/orders/{id}/copy over HTTP, on a real database. All data is fake.
const ORIGIN = "https://gofast.example";
let world: OrderWorld;
let owner: Who;
let merchant: Who;

beforeAll(async () => {
  world = await startOrderWorld();
  await world.q("update core.pricing_settings set fragile_fee_millimes = 1500");
  owner = await world.account("individual");
  merchant = await world.account("merchant");
  // R104: its orders carry COD
  await approveContract(world.testDb, await companyOf(merchant));
}, 240_000);
afterAll(async () => world?.stop());

const companyOf = async (who: Who) =>
  (await world.q("select company_id from core.company_members where account_id = $1", [who.id]))
    .rows[0].company_id as string;
const get = (who: Who | null, url: string) =>
  world.app.inject({
    method: "GET",
    url,
    headers: who ? { cookie: `session=${who.cookie}` } : {},
  });
const copy = (who: Who | null, id: string) => get(who, `/v1/orders/${id}/copy`);
const copied = async (who: Who, id: string) => {
  const res = await copy(who, id);
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const post = (who: Who, url: string, body: unknown) =>
  world.app.inject({
    method: "POST",
    url,
    remoteAddress: "10.61.0.1",
    payload: body as object,
    headers: { origin: ORIGIN, cookie: `session=${who.cookie}`, "idempotency-key": randomUUID() },
  });
const zoneOf = async (name: string) =>
  (await world.q("select id from core.zones where name = $1", [name])).rows[0].id as string;

/** A body with every field a copy gives set to something of its own. */
const fullBody = async (who: Who, cod?: number[]) => {
  const body = (await world.orderBody(who)) as any;
  body.sender.name = "Expediteur Complet Test";
  body.sender.address.landmark = "Porte bleue";
  body.recipient = {
    name: "Destinataire Complet Test",
    phone: "+21620999002",
    // picked from the list, no pin
    address: { text: "7 Rue du Repere", landmark: "Face au cafe", zone_id: await zoneOf("Bravo") },
    instructions: "Sonner deux fois",
    sms_locale: "ar",
  };
  const parcels = [{ weight_g: 2500 }, { weight_g: 1000 }];
  const quote = await post(who, "/v1/quotes", {
    service: "standard",
    parcel_type: "small",
    parcels,
    packaging: true,
    fragile: true,
    declared_value_millimes: 120000,
    departure: body.sender.address,
    arrival: body.recipient.address,
  });
  expect(quote.statusCode, quote.body).toBe(201);
  body.quote_id = quote.json().id;
  body.accepted_total_millimes = quote.json().total_millimes;
  body.parcel = {
    type: "small",
    parcels,
    content: "Livres",
    declared_value_millimes: 120000,
    fragile: true,
    packaging: true,
    ...(cod ? { cod_millimes: cod } : {}),
  };
  return body;
};

const expected = async (body: any, cod: number[]) => ({
  sender: {
    name: body.sender.name,
    phone: body.sender.phone,
    address: { ...body.sender.address, zone_id: await zoneOf("Alpha") },
  },
  recipient: {
    name: body.recipient.name,
    phone: body.recipient.phone,
    address: { ...body.recipient.address, pin: null },
    instructions: body.recipient.instructions,
    sms_locale: body.recipient.sms_locale,
  },
  parcel: {
    type: "small",
    parcels: body.parcel.parcels,
    content: "Livres",
    declared_value_millimes: 120000,
    fragile: true,
    packaging: true,
    cod_millimes: cod,
  },
  service: "standard",
});

describe("CMD-11: the copy of a past order", () => {
  it("CMD-11: every field typed at createOrder comes back, and the read writes nothing", async () => {
    const body = await fullBody(owner);
    const order = await world.place(owner, randomUUID(), body);
    const count = async () =>
      (
        await world.q(
          "select (select count(*) from core.orders)::int as o, (select count(*) from core.status_events)::int as e, (select updated_at from core.orders where id = $1) as u",
          [order.id],
        )
      ).rows[0];
    const before = await count();
    expect(await copied(owner, order.id)).toEqual(await expected(body, [0, 0]));
    expect(await count()).toEqual(before);
  });

  it("CMD-11 PRO-04: a merchant gets the COD of each parcel, and a colleague of the company reads it", async () => {
    const body = await fullBody(merchant, [40000, 0]);
    const order = await world.place(merchant, randomUUID(), body);
    const want = await expected(body, [40000, 0]);
    expect(await copied(merchant, order.id)).toEqual(want);
    const colleague = await world.account("merchant");
    await world.q(
      "update core.company_members set company_id = (select company_id from core.company_members where account_id = $1) where account_id = $2",
      [merchant.id, colleague.id],
    );
    expect(await copied(colleague, order.id)).toEqual(want);
  });

  it("CMD-11 R202: another account, an unknown id and a malformed one answer as getOrder; a guest 401; staff 403", async () => {
    const order = await world.place(owner);
    const other = await world.account("individual");
    const otherShop = await world.account("merchant");
    for (const [who, id] of [
      [other, order.id],
      [otherShop, order.id],
      [owner, randomUUID()],
      [owner, "not-an-id"],
      [null, order.id],
    ] as const) {
      const [a, b] = [await copy(who, id), await get(who, `/v1/orders/${id}`)];
      expect([a.statusCode, a.json().error.code]).toEqual([b.statusCode, b.json().error.code]);
    }
    expect((await copy(other, order.id)).statusCode).toBe(404);
    expect((await copy(null, order.id)).statusCode).toBe(401);
    for (const role of ["agent", "operations", "admin", "accountant"])
      expect((await copy(await world.account(role), order.id)).statusCode, role).toBe(403);
  });

  it("CMD-11 SUI-03: a landmark the recipient corrected through the link is never given to the sender", async () => {
    const made = await post(owner, "/v1/orders", await fullBody(owner));
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().id as string;
    const token = "f".repeat(64);
    await world.q(
      "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', now() + interval '1 day')",
      [id, token],
    );
    await world.q(
      "select core.recipient_link_apply($1, now(), null, 'Code de porte 1234', null, null, null)",
      [token],
    );
    const { recipient, sender } = await copied(owner, id);
    expect(recipient.address).toMatchObject({ text: "7 Rue du Repere", landmark: "" });
    expect(sender.address.landmark).toBe("Porte bleue");
    // A staff edit makes a new address row: the landmark typed again by staff is still not the sender's.
    const staff = await world.account("operations");
    const edited = await world.app.inject({
      method: "PATCH",
      url: `/v1/orders/${id}`,
      payload: {
        accepted_total_millimes: made.json().total_millimes,
        recipient: {
          address: {
            text: "9 Rue du Repere",
            landmark: "Code de porte 1234",
            zone_id: await zoneOf("Bravo"),
          },
        },
      },
      headers: { origin: ORIGIN, cookie: `session=${staff.cookie}` },
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect((await copied(owner, id)).recipient.address).toMatchObject({
      text: "9 Rue du Repere",
      landmark: "",
    });
  });

  it("CMD-11: a parcel weighed heavier still gives the declared weight", async () => {
    const order = await world.place(owner);
    await world.q("update core.parcels set weight_measured_g = 9000 where order_id = $1", [
      order.id,
    ]);
    expect((await copied(owner, order.id)).parcel.parcels).toEqual([
      { weight_g: 1000 },
      { weight_g: 3500 },
    ]);
  });

  it("CMD-11 R205 R206: an order made from the copy takes today's price, the old one keeps its own", async () => {
    const old = await world.place(owner);
    await addPriceList(world.q, [{ service: "standard", millimes: 19000 }]);
    const c = await copied(owner, old.id);
    const address = ({ pin, zone_id, ...a }: any) => ({
      ...a,
      ...(pin ? { pin } : {}),
      ...(zone_id ? { zone_id } : {}),
    });
    const quote = await post(owner, "/v1/quotes", {
      service: c.service,
      parcel_type: c.parcel.type,
      parcels: c.parcel.parcels,
      fragile: c.parcel.fragile,
      declared_value_millimes: c.parcel.declared_value_millimes,
      packaging: c.parcel.packaging,
      departure: address(c.sender.address),
      arrival: address(c.recipient.address),
    });
    expect(quote.statusCode, quote.body).toBe(201);
    expect(quote.json().total_millimes).not.toBe(old.total_millimes);
    const at = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const parcel = { ...c.parcel, cod_millimes: undefined };
    const made = await world.place(owner, randomUUID(), {
      quote_id: quote.json().id,
      accepted_total_millimes: quote.json().total_millimes,
      sender: {
        name: c.sender.name,
        phone: c.sender.phone,
        address: address(c.sender.address),
        slot: { start_at: at(24), end_at: at(26) },
      },
      recipient: { ...c.recipient, address: address(c.recipient.address) },
      parcel,
      service: { code: c.service },
      payment_mode: "cashPickup",
      terms_accepted: true,
    });
    expect(made.total_millimes).toBe(quote.json().total_millimes);
    const kept = (await get(owner, `/v1/orders/${old.id}`)).json();
    expect(kept.total_millimes).toBe(old.total_millimes);
  });
});
