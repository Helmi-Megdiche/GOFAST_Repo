/* eslint-disable @typescript-eslint/no-explicit-any -- the answers are read as plain JSON */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MemoryFileStore } from "../files/file-store.ts";
import { account, asApp, codeOf } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// SUI-06 (0151): the driver of a delivery under way, for the customer who ordered and for the recipient through their link. Fake names, fake
// phones. The points come in through POST /v1/positions and the mission moves by the driver's and the dispatcher's own routes.

const PIN_AT = { lat: 36.85, lng: 10.25 };
const NONE = {
  state: "none",
  first_name: null,
  position: null,
  destination: null,
  can_call: false,
};
let env: Env;
beforeAll(async () => {
  env = await startDelivery({ files: new MemoryFileStore() });
}, 240_000);
afterAll(async () => {
  await env?.stop();
});

type S = { cookie: string };
type D = { id: string; bearer: string; device: string };

let ips = 0;
const call = async (
  method: "GET" | "PATCH" | "POST",
  url: string,
  o: { s?: S | null; bearer?: string; body?: unknown; ip?: string } = {},
) => {
  ips += 1; // one address per call unless the test is about the limits
  const r = await env.app.inject({
    method,
    url,
    remoteAddress: o.ip ?? `10.148.${Math.floor(ips / 250)}.${ips % 250}`,
    payload: o.body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
      ...(o.s ? { cookie: `session=${o.s.cookie}` } : {}),
      ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
    },
  });
  return {
    status: r.statusCode,
    cache: r.headers["cache-control"],
    text: r.body,
    body: (r.body ? r.json() : null) as any,
  };
};
const mine = (s: S | null, order: string) => call("GET", `/v1/orders/${order}/driver`, { s });
const byLink = (tok: string, ip?: string) =>
  call("GET", `/v1/recipient-links/${tok}/driver`, { ip });
const newToken = () => randomBytes(16).toString("base64url");

/** A live recipient link of the order. */
async function linkOf(order: string, expiresInMs = 40 * 86_400_000) {
  const tok = newToken();
  await env.q(
    "insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)",
    [order, createHash("sha256").update(tok).digest("hex"), env.iso(expiresInMs)],
  );
  return tok;
}
const setPin = (order: string) =>
  env.q(
    `update core.addresses set location = $2::public.geography
      where id = (select r.address_id from core.orders o join core.recipients r on r.id = o.recipient_id where o.id = $1)`,
    [order, `SRID=4326;POINT(${PIN_AT.lng} ${PIN_AT.lat})`],
  );

/** A picked-up order with a proposed delivery mission, its sender's session, its link and a pinned address. */
async function setup(o: { n?: number; merchant?: boolean; driver?: D; pin?: boolean } = {}) {
  const d: D = o.driver ?? (await env.driver());
  const m = await env.delivery(d.id, { n: o.n ?? 1, merchant: o.merchant });
  if (o.pin !== false) await setPin(m.order);
  const row = await env.one("select created_by, owner_company_id from core.orders where id = $1", [
    m.order,
  ]);
  const owner = await env.session(row.created_by as string);
  return {
    d,
    ...m,
    owner,
    company: row.owner_company_id as string | null,
    tok: await linkOf(m.order),
  };
}
async function accept(d: D, mission: string) {
  expect((await env.accept(d, mission)).statusCode).toBe(200);
}
/** A point sent by the driver app, taken `offsetMs` from the test clock. */
async function send(d: D, o: { offsetMs?: number; lat?: number; lng?: number; acc?: number } = {}) {
  const occurred_at = env.iso(o.offsetMs ?? 0);
  const point = { lat: o.lat ?? 36.81, lng: o.lng ?? 10.19 };
  const res = await call("POST", "/v1/positions", {
    bearer: d.bearer,
    body: { items: [{ event_id: randomUUID(), occurred_at, ...point, accuracy_m: o.acc ?? 12 }] },
  });
  expect(res.body).toEqual({ recorded: 1, ignored: 0 });
  return { ...point, at: occurred_at };
}
/** Accepted, with a fresh point. */
async function onTheWay(o: Parameters<typeof setup>[0] = {}) {
  const x = await setup(o);
  await accept(x.d, x.mission);
  const position = await send(x.d);
  return { ...x, position };
}
/** What the owner and the link both read. */
async function both(x: { owner: S; order: string; tok: string }) {
  const [a, b] = [await mine(x.owner, x.order), await byLink(x.tok)];
  for (const r of [a, b]) expect([r.status, r.cache]).toEqual([200, "no-store"]);
  expect(b.body).toEqual(a.body);
  return a.body;
}
async function customer(role: "individual" | "merchant", company?: string) {
  const id = await account(env.testDb, role);
  if (role === "merchant") {
    const c =
      company ??
      ((await env.one("insert into core.companies (legal_name) values ('Autre Test') returning id"))
        .id as string);
    await env.q(
      "insert into core.company_members (company_id, account_id, role) values ($1, $2, 'user')",
      [c, id],
    );
  }
  return env.session(id);
}

describe("SUI-06 who sees the driver", () => {
  it("SUI-06 the sender and the recipient's link see first name, point and destination while accepted and while arrived", async () => {
    const x = await onTheWay();
    const expected = {
      state: "onTheWay",
      first_name: "Karim",
      position: x.position,
      destination: PIN_AT,
      can_call: false, // SUI-08: calls are off here
    };
    expect(await both(x)).toEqual(expected);
    env.clock.now += 60_000;
    expect((await env.event(x.d, x.mission, { type: "arrived" })).statusCode).toBe(200);
    const position = await send(x.d, { lat: 36.849, lng: 10.249 });
    const res = await both(x);
    expect(res).toEqual({ ...expected, position });
    // the contract's keys, and nothing of the driver but the first name
    expect(Object.keys(res).sort()).toEqual([
      "can_call",
      "destination",
      "first_name",
      "position",
      "state",
    ]);
    expect(Object.keys(res.position).sort()).toEqual(["at", "lat", "lng"]);
    expect(Object.keys(res.destination).sort()).toEqual(["lat", "lng"]);
    const raw = (await mine(x.owner, x.order)).text;
    for (const secret of ["Ben", "Salah", "+216", x.d.id]) expect(raw).not.toContain(secret);
  });

  it("SUI-06 a member of the merchant's team sees it; another individual and another company get 404", async () => {
    const x = await onTheWay({ merchant: true });
    const member = await customer("merchant", x.company!);
    expect((await mine(member, x.order)).body).toMatchObject({
      state: "onTheWay",
      first_name: "Karim",
    });
    for (const other of [await customer("individual"), await customer("merchant")]) {
      const res = await mine(other, x.order);
      expect([res.status, res.cache]).toEqual([404, "no-store"]);
    }
    expect((await mine(member, randomUUID())).status).toBe(404);
  });

  it("SUI-06 staff and the driver get 403, no session 401", async () => {
    const x = await onTheWay();
    for (const role of ["agent", "operations", "logistics", "admin", "management"]) {
      expect((await mine(await env.staff(role), x.order)).status, role).toBe(403);
    }
    const web = await env.session(x.d.id, true, { deviceId: x.d.device, bearer: false });
    expect((await mine(web, x.order)).status).toBe(403);
    expect((await mine(null, x.order)).status).toBe(401);
  });

  it("SUI-06 a dead, expired or unknown link is 404, a malformed token 400; a 404 is not cached", async () => {
    const x = await onTheWay();
    const y = await setup();
    await env.q("update core.recipient_links set expires_at = $2 where order_id = $1", [
      y.order,
      env.iso(),
    ]);
    const z = await setup();
    await env.q("update core.orders set ended_at = $2 where id = $1", [
      z.order,
      env.iso(-24 * 3_600_000),
    ]);
    for (const tok of [y.tok, z.tok, newToken()]) {
      const res = await byLink(tok);
      expect([res.status, res.cache]).toEqual([404, "no-store"]);
    }
    expect((await byLink("nope")).status).toBe(400);
    expect((await byLink(x.tok)).status).toBe(200);
  });

  it("SUI-06 the link's misses are those of getRecipientLink: unknown and malformed tokens count, then 429", async () => {
    const x = await onTheWay();
    const ip = "10.149.0.1";
    for (let i = 0; i < 10; i++) {
      expect((await byLink(newToken(), ip)).status).toBe(404);
      expect((await byLink("nope", ip)).status).toBe(400);
    }
    for (const tok of [x.tok, newToken(), "nope"]) {
      const res = await byLink(tok, ip);
      if (tok === "nope") expect(res.status).toBe(429);
      else expect([res.status, res.cache]).toEqual([429, "no-store"]);
    }
    expect((await call("GET", `/v1/recipient-links/${x.tok}`, { ip })).status).toBe(429);
    expect((await byLink(x.tok)).status).toBe(200);
  });

  it("SUI-06 the app login cannot execute core.driver_on_the_way", async () => {
    const x = await onTheWay();
    expect(
      await codeOf(
        asApp(env.testDb, null, "select core.driver_on_the_way($1, now(), 1000)", [x.order]),
      ),
    ).toBe("42501");
  });
});

describe("SUI-06 during the delivery only", () => {
  it("SUI-06 before the departure (mission proposed, or the pickup under way) nothing, though the driver has fresh points", async () => {
    const x = await setup();
    await send(x.d);
    expect(await both(x)).toEqual(NONE);
    await env.q("update core.orders set status = 'confirmed' where id = $1", [x.order]);
    await env.q(
      "update core.missions set kind = 'pickup', status = 'accepted', accepted_at = $2 where id = $1",
      [x.mission, env.iso(-60_000)],
    );
    expect(await both(x)).toEqual(NONE);
  });

  it("SUI-06 after the hand-over nothing, for the sender and for the link during its 24 h", async () => {
    const x = await onTheWay();
    await env.setCode(x.parcels[0]!, "4821");
    expect((await env.event(x.d, x.mission, { type: "arrived" })).statusCode).toBe(200);
    const proof = await env.proof(x.d, x.parcels[0]!, env.proofBody("4821"));
    expect(proof.json().proof_status).toBe("verified");
    await send(x.d);
    expect(await both(x)).toEqual(NONE);
  });

  it("SUI-06 after a failed delivery nothing; after a second departure by another driver, the new name and only that driver's points", async () => {
    const x = await onTheWay();
    expect((await env.event(x.d, x.mission, { type: "arrived" })).statusCode).toBe(200);
    const failed = await env.event(x.d, x.mission, {
      type: "deliveryFailed",
      parcels: [
        {
          parcel_id: x.parcels[0],
          reason_code: "recipientAbsent",
          photo_id: await env.photo(x.d.id, x.mission),
          offline_failed_attempts: 0,
        },
      ],
    });
    expect(failed.statusCode).toBe(200);
    await send(x.d);
    expect(await both(x)).toEqual(NONE);

    const retried = await env.staffPost(
      await env.staff("operations"),
      `/v1/parcels/${x.parcels[0]}/retry`,
      { from: "delivery_failed" },
    );
    expect(retried.statusCode).toBe(200);
    const next = await env.driver();
    await env.q("update core.accounts set full_name = 'Walid Second Test' where id = $1", [
      next.id,
    ]);
    await readyDriver(env.q, next.id, { seen: env.iso() });
    const assigned = await call("POST", "/v1/dispatch/assignments", {
      s: await env.staff("logistics"),
      body: { order_id: x.order, driver_id: next.id },
    });
    expect(assigned.status).toBe(201);
    expect(await both(x)).toEqual(NONE);
    await accept(next, assigned.body.mission_id);
    // the first driver still sends points: they are not of this delivery
    await send(x.d, { lat: 36.7 });
    expect(await both(x)).toMatchObject({ first_name: "Walid", position: null });
    const position = await send(next, { lat: 36.83 });
    expect(await both(x)).toMatchObject({ first_name: "Walid", position });
  });

  it("SUI-06 after the mission is taken back nothing", async () => {
    const x = await onTheWay();
    await env.q("update core.missions set end_reason = 'withdrawn' where id = $1", [x.mission]);
    expect(await both(x)).toEqual(NONE);
  });

  it("SUI-06 another customer of the same driver, with a proposed mission only, sees nothing", async () => {
    const x = await onTheWay();
    const other = await setup({ driver: x.d });
    expect(await both(other)).toEqual(NONE);
    expect((await mine(other.owner, x.order)).status).toBe(404);
  });
});

describe("SUI-06 which point, name and destination", () => {
  it("SUI-06 a driver with two deliveries: no point for one customer while stopped at the other's, nor until a point taken over 2 minutes after", async () => {
    const x = await onTheWay();
    const other = await setup({ driver: x.d });
    await accept(x.d, other.mission);
    env.clock.now += 1000;
    const moving = await send(x.d, { lat: 36.82 });
    expect(await both(x)).toMatchObject({ position: moving });
    expect(await both(other)).toMatchObject({ position: moving });
    await env.q("update core.missions set status = 'arrived', arrived_at = $2 where id = $1", [
      x.mission,
      env.iso(),
    ]);
    expect(await both(x)).toMatchObject({ position: moving });
    expect(await both(other)).toMatchObject({ first_name: "Karim", position: null });
    await env.q("update core.missions set status = 'finished', finished_at = $2 where id = $1", [
      x.mission,
      env.iso(),
    ]);
    expect(await both(other)).toMatchObject({ position: null });
    env.clock.now += 120_000;
    await send(x.d, { lat: 36.82 });
    expect(await both(other)).toMatchObject({ position: null });
    env.clock.now += 1;
    const left = await send(x.d, { lat: 36.84 });
    expect(await both(other)).toMatchObject({ position: left });
  });

  it("SUI-06 an offer to the same driver that is withdrawn hides nothing", async () => {
    const x = await onTheWay();
    const other = await setup({ driver: x.d });
    await env.q(
      "update core.missions set status = 'finished', end_reason = 'withdrawn', finished_at = $2 where id = $1",
      [other.mission, env.iso()],
    );
    env.clock.now += 1000;
    const position = await send(x.d);
    expect(await both(x)).toMatchObject({ position });
  });

  it("SUI-06 a point taken before the departure is not given", async () => {
    const x = await setup();
    await send(x.d);
    env.clock.now += 1;
    await accept(x.d, x.mission);
    expect(await both(x)).toMatchObject({
      state: "onTheWay",
      first_name: "Karim",
      position: null,
    });
  });

  it("SUI-06 a point as old as driver_presence_seconds is given, one millisecond older is not", async () => {
    const x = await onTheWay();
    const { s } = await env.one("select driver_presence_seconds as s from core.pricing_settings");
    env.clock.now += Number(s) * 1000;
    expect((await both(x)).position).toEqual(x.position);
    env.clock.now += 1;
    expect(await both(x)).toMatchObject({ first_name: "Karim", position: null });
  });

  it("SUI-06 a point less precise than 1000 m is not given; at 1000 m it is", async () => {
    const x = await onTheWay();
    env.clock.now += 1000;
    await send(x.d, { acc: 1000.5 });
    expect((await both(x)).position).toBeNull();
    env.clock.now += 1000;
    const position = await send(x.d, { acc: 1000 });
    expect((await both(x)).position).toEqual(position);
  });

  it("SUI-06 a driver off duty: no position, the name stays", async () => {
    const x = await onTheWay();
    await env.q("update core.driver_duty set on_duty = false, since = null where driver_id = $1", [
      x.d.id,
    ]);
    expect(await both(x)).toMatchObject({
      state: "onTheWay",
      first_name: "Karim",
      position: null,
    });
  });

  it("SUI-06 the destination is the address pin, never the position the recipient shared; null without a pin", async () => {
    const x = await onTheWay();
    const without = await onTheWay({ pin: false });
    for (const t of [x.tok, without.tok]) {
      const patched = await call("PATCH", `/v1/recipient-links/${t}`, {
        body: { position: { lat: 36.9, lng: 10.3, accuracy_m: 8 } },
      });
      expect(patched.status).toBe(200);
    }
    expect((await both(x)).destination).toEqual(PIN_AT);
    expect((await both(without)).destination).toBeNull();
  });

  it("SUI-06 a closed driver account: no first name", async () => {
    const x = await onTheWay();
    await env.q(
      `update core.accounts set status = 'closed', closed_at = $2, full_name = null, phone_e164 = null, email = null, google_sub = null,
              password_hash = null, phone_verified_at = null where id = $1`,
      [x.d.id, env.iso()],
    );
    expect(await both(x)).toMatchObject({ state: "onTheWay", first_name: null });
  });

  it("SUI-06 R405 the public tracking by number gives no driver, name or position during the delivery", async () => {
    const x = await onTheWay();
    const { tracking_number } = await env.one(
      "select tracking_number from core.orders where id = $1",
      [x.order],
    );
    const res = await call("GET", `/v1/tracking/${tracking_number}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual([
      "eta_at",
      "eta_from",
      "from_city",
      "history",
      "parcel_count",
      "parcel_outcomes",
      "status",
      "to_city",
    ]);
    for (const line of res.body.history) expect(Object.keys(line).sort()).toEqual(["at", "status"]);
    // Without the times: "36.81" also matches one such as 08:51:36.81.
    const text = res.text.replace(/"at":"[^"]*"/g, '"at":""');
    for (const secret of ["driver", "Karim", "36.81", "10.19", String(PIN_AT.lat), x.d.id])
      expect(text).not.toContain(secret);
  });
});
