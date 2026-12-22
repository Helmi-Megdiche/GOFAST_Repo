import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { customersOptions } from "../customers/wiring.ts";
import { Db } from "../db/index.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { ordersOptions } from "../orders/wiring.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { PROVISIONAL } from "../provisional.ts";
import { startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-221 (P2a): listOrders (staff filters), getOrder (staff block, actor) and findCustomer over HTTP, against a real database and Redis.
// The SQL and the rights are tested on their own in staff-orders-db.int.test.ts. All names and phones are fake.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let zone1: string;
let zone2: string;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

beforeAll(async () => {
  testDb = await startTestDb();
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, ordersOptions(deps), customersOptions(deps));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
  const zones = (await q("select id from core.zones order by id limit 2")).rows;
  zone1 = zones[0].id;
  zone2 = zones[1].id;
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any; headers: Record<string, unknown> }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Json;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: Json): Json =>
  typeof node.$ref === "string"
    ? deref(
        (node.$ref as string)
          .split("/")
          .slice(1)
          .reduce((n: Json, k: string) => n[k], spec),
      )
    : node;
/** The answer's body against the contract's schema for that status (RV-12): it can fail. */
const matchesContract = (path: string, method: string, status: number, body: unknown) =>
  ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  })(body);
const get = (url: string, cookie?: string): Promise<Res> =>
  app.inject({
    method: "GET",
    url,
    remoteAddress: "10.221.0.1",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  }) as unknown as Promise<Res>;

let phoneSeq = 0;
/** A signed-in account of a role. Customers are individuals with their own orders (no company). */
async function person(
  role: string,
  name = "Test",
): Promise<{ id: string; cookie: string; phone: string }> {
  const customer = role === "individual";
  phoneSeq += 1;
  const phone = `+2162288${String(1000 + phoneSeq)}`;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, $3, $4) returning id`,
      [customer ? "customer" : "staff", role, name, phone],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  const driver =
    role === "driver"
      ? {
          deviceId: (
            await q(
              `insert into core.driver_devices (driver_id, device_hash, pin_hash) values ($1, $2, 'x') returning id`,
              [id, randomUUID().replace(/-/g, "").padEnd(43, "A")],
            )
          ).rows[0].id as string,
          bearer: false,
        }
      : undefined;
  return {
    id,
    phone,
    cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver),
  };
}

let seq = 0;
/** An order of an individual customer, as the API writes it (both slots, both zones, a sender). */
async function orderOf(
  owner: string,
  o: {
    sender?: string;
    senderPhone?: string;
    recipient?: string;
    service?: string;
    status?: string;
    createdBy?: string;
  } = {},
): Promise<{ id: string; tracking: string }> {
  seq += 1;
  const id = randomUUID();
  const address = (
    await q(
      `insert into core.addresses (owner_account_id, line) values ($1, 'Rue Test') returning id`,
      [owner],
    )
  ).rows[0].id as string;
  const recipient = (
    await q(
      `insert into core.recipients (owner_account_id, name, phone_e164, address_id) values ($1, $2, '+21620100099', $3) returning id`,
      [owner, o.recipient ?? "Destinataire Test", address],
    )
  ).rows[0].id as string;
  const tracking = `FG-H${String(seq).padStart(3, "0")}-0000`;
  await q(
    `insert into core.orders (id, tracking_number, owner_account_id, created_by, service, payment_mode, freight_payer, total_millimes,
       pickup_address_id, recipient_id, status, sender_name, sender_phone, pickup_slot_start, pickup_slot_end, departure_zone_id, arrival_zone_id)
     values ($1, $2, $3, $4, $5, 'cashPickup', 'sender', 5000, $6, $7, $8, $9, $10, now(), now() + interval '2 hours', $11, $12)`,
    [
      id,
      tracking,
      owner,
      o.createdBy ?? owner,
      o.service ?? "standard",
      address,
      recipient,
      o.status ?? "confirmed",
      o.sender ?? "Expediteur Test",
      o.senderPhone ?? "+21620100001",
      zone1,
      zone2,
    ],
  );
  return { id, tracking };
}
const trackings = (res: Res): string[] =>
  (res.json().items as { tracking_number: string }[]).map((i) => i.tracking_number).sort();

describe("BO-03 DR04 GH-221: listOrders, the staff filters (HTTP)", () => {
  let owner: { id: string; cookie: string };
  let samir: { id: string; tracking: string };
  let karim: { id: string; tracking: string };
  let withDriver: { id: string; tracking: string };
  let driver: { id: string };

  beforeAll(async () => {
    owner = await person("individual", "Client Test Liste");
    samir = await orderOf(owner.id, {
      sender: "Samir Exemple",
      senderPhone: "+21620811111",
      service: "express",
    });
    karim = await orderOf(owner.id, { sender: "Karim Exemple", recipient: "Nour Modele" });
    withDriver = await orderOf(owner.id);
    driver = await person("driver", "Livreur Test Http");
    await q(
      `insert into core.missions (order_id, driver_id, kind, status) values ($1, $2, 'pickup', 'proposed')`,
      [withDriver.id, driver.id],
    );
  });

  it.each([
    ["q", "q=abc"],
    ["service", "service=express"],
    ["zone", `zone=${randomUUID()}`],
    ["driver_id", `driver_id=${randomUUID()}`],
    ["customer_record_id", `customer_record_id=${randomUUID()}`],
    ["unassigned", "unassigned=true"],
    ["unassigned", "unassigned=false"],
    ["late", "late=true"],
    ["late", "late=false"],
  ])(
    "DR04: a customer who sends %s (%s) gets 400 VALIDATION_FAILED, reason staffOnly on that field",
    async (name, query) => {
      const res = await get(`/v1/orders?${query}`, owner.cookie);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toMatchObject({
        code: "VALIDATION_FAILED",
        fields: [{ name, reason: "staffOnly" }],
      });
      expect(matchesContract("/v1/orders", "get", 400, res.json())).toBe(true);
    },
  );

  it("a customer's plain list is unchanged: their own orders, no `staff` filter needed", async () => {
    const res = await get("/v1/orders", owner.cookie);
    expect(res.statusCode).toBe(200);
    expect(trackings(res)).toEqual([samir.tracking, karim.tracking, withDriver.tracking].sort());
    expect(matchesContract("/v1/orders", "get", 200, res.json())).toBe(true);
  });

  it("BO-03 q: a phone is exact, a tracking prefix matches, a name goes through the trigram search", async () => {
    const agent = await person("agent");
    expect(
      trackings(await get(`/v1/orders?q=${encodeURIComponent("+21620811111")}`, agent.cookie)),
    ).toEqual([samir.tracking]);
    expect(
      trackings(await get(`/v1/orders?q=${samir.tracking.slice(0, 6)}`, agent.cookie)),
    ).toEqual(expect.arrayContaining([samir.tracking, karim.tracking]));
    expect(trackings(await get("/v1/orders?q=amir", agent.cookie))).toEqual([samir.tracking]);
    expect(trackings(await get("/v1/orders?q=Nour", agent.cookie))).toEqual([karim.tracking]);
  });

  it("BO-03 RV-22: a q with a NUL character is 400 VALIDATION_FAILED on q, not a 500", async () => {
    const agent = await person("agent");
    for (const text of ["abc\u0000def", "+21620811111\u0000"]) {
      const res = await get(`/v1/orders?q=${encodeURIComponent(text)}`, agent.cookie);
      expect([text, res.statusCode, res.json().error?.code ?? res.json().code]).toEqual([
        text,
        400,
        "VALIDATION_FAILED",
      ]);
    }
  });

  it("BO-03: a phone typed in another form finds the same order (spaces, 00216, no prefix)", async () => {
    const agent = await person("agent");
    for (const text of ["20 811 111", "0021620811111", "+216 20 811 111"])
      expect([
        text,
        trackings(await get(`/v1/orders?q=${encodeURIComponent(text)}`, agent.cookie)),
      ]).toEqual([text, [samir.tracking]]);
  });

  it("BO-03 q: 1 or 2 characters that are no tracking prefix answer 200 with an empty page, not a 400", async () => {
    const agent = await person("agent");
    for (const text of ["a", "sa", "%_"]) {
      const res = await get(`/v1/orders?q=${encodeURIComponent(text)}`, agent.cookie);
      expect([text, res.statusCode, res.json()]).toEqual([
        text,
        200,
        { items: [], next_cursor: null },
      ]);
    }
    // A single letter that starts a tracking number is a tracking search (the contract: "or its prefix")
    expect((await get("/v1/orders?q=F", agent.cookie)).json().items.length).toBeGreaterThan(0);
  });

  it("BO-03: service, driver_id, unassigned over HTTP, and the answer matches the contract", async () => {
    const ops = await person("operations");
    const express = await get("/v1/orders?service=express", ops.cookie);
    expect(trackings(express)).toEqual([samir.tracking]);
    expect(matchesContract("/v1/orders", "get", 200, express.json())).toBe(true);
    // BOR7 (DR03): the orders of one customer record, private or company (the company case is in customer-records.int.test.ts)
    expect(trackings(await get(`/v1/orders?customer_record_id=${owner.id}`, ops.cookie))).toEqual(
      [samir.tracking, karim.tracking, withDriver.tracking].sort(),
    );
    expect(
      trackings(await get(`/v1/orders?customer_record_id=${randomUUID()}`, ops.cookie)),
    ).toEqual([]);
    expect(trackings(await get(`/v1/orders?driver_id=${driver.id}`, ops.cookie))).toEqual([
      withDriver.tracking,
    ]);
    const unassigned = trackings(await get("/v1/orders?unassigned=true", ops.cookie));
    expect(unassigned).toEqual(expect.arrayContaining([samir.tracking, karim.tracking]));
    expect(unassigned).not.toContain(withDriver.tracking);
    expect(trackings(await get(`/v1/orders?zone=${zone1}`, ops.cookie))).toEqual(
      expect.arrayContaining([samir.tracking]),
    );
    expect((await get("/v1/orders?late=true", ops.cookie)).json()).toEqual({
      items: [],
      next_cursor: null,
    });
  });

  it("DR04: every staff role that reads orders may use the filters; a driver is refused (403) and nobody without a session (401)", async () => {
    for (const role of ["agent", "operations", "logistics", "customer_service", "admin"]) {
      const who = await person(role);
      expect([role, (await get("/v1/orders?q=amir", who.cookie)).statusCode]).toEqual([role, 200]);
    }
    expect((await get("/v1/orders?q=amir", (await person("driver")).cookie)).statusCode).toBe(403);
    expect((await get("/v1/orders?q=amir")).statusCode).toBe(401);
  });

  it("BO-03: the contract still refuses a malformed filter (400 from the guard, not the service)", async () => {
    const agent = await person("agent");
    for (const query of ["zone=nope", "driver_id=1", "unassigned=maybe", "service=air", "q="]) {
      expect([query, (await get(`/v1/orders?${query}`, agent.cookie)).statusCode]).toEqual([
        query,
        400,
      ]);
    }
  });
});

describe("BO-03 R105 GH-221: getOrder, the staff block and the actor (HTTP)", () => {
  it("staff get `staff` and `actor`; the owner gets null for both; the answers match the contract", async () => {
    const owner = await person("individual", "Client Test Detail");
    const agent = await person("agent", "Mehdi Test");
    const o = await orderOf(owner.id, { createdBy: agent.id });
    const driver = await person("driver", "Livreur Test Detail");
    await q(
      `insert into core.missions (order_id, driver_id, kind, status, accepted_at) values ($1, $2, 'pickup', 'accepted', now())`,
      [o.id, driver.id],
    );
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id) values ($1, 'order', $1, 'received', $2), ($1, 'order', $1, 'confirmed', $3)`,
      [o.id, owner.id, agent.id],
    );

    const asStaff = await get(`/v1/orders/${o.id}`, agent.cookie);
    expect(asStaff.statusCode).toBe(200);
    expect(asStaff.json().staff).toMatchObject({
      channel: "phone",
      driver: { id: driver.id, name: "Livreur Test Detail" },
      active_mission: { kind: "pickup", status: "accepted" },
    });
    expect(asStaff.json().events.map((e: { actor: unknown }) => e.actor)).toEqual([
      { kind: "customer", name: "Client Test Detail" },
      { kind: "staff", name: "Mehdi Test" },
    ]);
    expect(matchesContract("/v1/orders/{id}", "get", 200, asStaff.json())).toBe(true);

    const asOwner = await get(`/v1/orders/${o.id}`, owner.cookie);
    expect(asOwner.statusCode).toBe(200);
    expect(asOwner.json().staff).toBeNull();
    expect(asOwner.json().events.map((e: { actor: unknown }) => e.actor)).toEqual([null, null]);
    expect(JSON.stringify(asOwner.json())).not.toMatch(/Mehdi|Livreur/);
    expect(matchesContract("/v1/orders/{id}", "get", 200, asOwner.json())).toBe(true);

    // Another customer: 404, as before (R202).
    const stranger = await person("individual");
    expect((await get(`/v1/orders/${o.id}`, stranger.cookie)).statusCode).toBe(404);
  });

  it("R105: once the customer's account is closed, staff still see the event and its kind, and no name", async () => {
    const owner = await person("individual", "Client Test Ferme Http");
    const agent = await person("agent");
    const o = await orderOf(owner.id);
    await q(
      `insert into core.status_events (order_id, subject_type, subject_id, to_status, actor_id) values ($1, 'order', $1, 'received', $2)`,
      [o.id, owner.id],
    );
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [owner.id],
    );
    const res = await get(`/v1/orders/${o.id}`, agent.cookie);
    expect(res.statusCode).toBe(200);
    expect(res.json().events.map((e: { actor: unknown }) => e.actor)).toEqual([
      { kind: "customer", name: null },
    ]);
    expect(JSON.stringify(res.json())).not.toContain("Client Test Ferme Http");
    expect(matchesContract("/v1/orders/{id}", "get", 200, res.json())).toBe(true);
  });
});

describe("BO-04 DR04 DR12 GH-221: findCustomer (HTTP)", () => {
  it("DR04 DR12: Agent, Operations and Admin get 200 with the CustomerLookup; no other role does", async () => {
    const customer = await person("individual", "Client Test Recherche");
    for (const role of ["agent", "operations", "admin"]) {
      const who = await person(role);
      const res = await get(
        `/v1/customers?phone=${encodeURIComponent(customer.phone)}`,
        who.cookie,
      );
      expect([role, res.statusCode]).toEqual([role, 200]);
      expect(res.json()).toEqual({
        id: customer.id,
        kind: "customer",
        name: "Client Test Recherche",
        phone_verified: false,
      });
      expect(matchesContract("/v1/customers", "get", 200, res.json())).toBe(true);
    }
    for (const role of [
      "logistics",
      "customer_service",
      "accountant",
      "management",
      "cashier",
      "driver",
      "individual",
    ]) {
      const who = await person(role);
      const res = await get(
        `/v1/customers?phone=${encodeURIComponent(customer.phone)}`,
        who.cookie,
      );
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect(
      (await get(`/v1/customers?phone=${encodeURIComponent(customer.phone)}`)).statusCode,
    ).toBe(401);
  });

  it("R105 DR12: a closed account, a staff account, a driver and an unknown phone give the very same 404 body", async () => {
    const agent = await person("agent");
    const closed = await person("individual");
    const closedPhone = closed.phone;
    await q(
      `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
              google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
      [closed.id],
    );
    const staff = await person("operations");
    const driver = await person("driver");
    const bodies: unknown[] = [];
    for (const phone of [closedPhone, staff.phone, driver.phone, "+21629000000"]) {
      const res = await get(`/v1/customers?phone=${encodeURIComponent(phone)}`, agent.cookie);
      expect([phone, res.statusCode]).toEqual([phone, 404]);
      expect(matchesContract("/v1/customers", "get", 404, res.json())).toBe(true);
      // everything but the trace id of the request
      bodies.push({ ...(res.json().error as Record<string, unknown>), trace_id: undefined });
    }
    for (const b of bodies) expect(b).toEqual(bodies[0]);
  });

  it("BO-04: a bad phone is 400 and not audited; each real lookup (found or not) writes one audit row as the staff user, with no complete phone", async () => {
    const agent = await person("agent");
    const customer = await person("individual", "Client Test Audit");
    const before = (
      await one("select count(*)::int as n from gestion.audit_events where actor_id = $1", [
        agent.id,
      ])
    ).n as number;
    expect((await get("/v1/customers?phone=0612345678", agent.cookie)).statusCode).toBe(400);
    expect((await get("/v1/customers", agent.cookie)).statusCode).toBe(400);
    await get(`/v1/customers?phone=${encodeURIComponent(customer.phone)}`, agent.cookie);
    await get("/v1/customers?phone=%2B21629111111", agent.cookie);
    const rows = (
      await q(
        `select action, entity, entity_id, details from gestion.audit_events where actor_id = $1 order by at, id`,
        [agent.id],
      )
    ).rows.slice(before);
    expect(rows.map((r) => [r.action, r.entity, r.details])).toEqual([
      ["customerLookup", "customer", { found: true, phone_tail: customer.phone.slice(-4) }],
      ["customerLookup", "customer", { found: false, phone_tail: "1111" }],
    ]);
    expect(rows[0]!.entity_id).toBe(customer.id);
    expect(JSON.stringify(rows)).not.toContain("+216");
  });

  it("BO-04: after the limit (provisional, per staff user) the next lookup is 429 TOO_MANY_ATTEMPTS with Retry-After, and is not audited; another user is not affected", async () => {
    const { limit } = PROVISIONAL.customerLookupsPerStaff;
    const agent = await person("agent");
    const other = await person("operations");
    for (let i = 0; i < limit; i++) {
      const res = await get("/v1/customers?phone=%2B21629222222", agent.cookie);
      expect([i, res.statusCode]).toEqual([i, 404]);
    }
    const audited = (
      await one("select count(*)::int as n from gestion.audit_events where actor_id = $1", [
        agent.id,
      ])
    ).n;
    expect(audited).toBe(limit);
    const blocked = await get("/v1/customers?phone=%2B21629222222", agent.cookie);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json().error.code).toBe("TOO_MANY_ATTEMPTS");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    expect(matchesContract("/v1/customers", "get", 429, blocked.json())).toBe(true);
    expect(
      (
        await one("select count(*)::int as n from gestion.audit_events where actor_id = $1", [
          agent.id,
        ])
      ).n,
    ).toBe(audited);
    expect((await get("/v1/customers?phone=%2B21629222222", other.cookie)).statusCode).toBe(404);
  });
});
