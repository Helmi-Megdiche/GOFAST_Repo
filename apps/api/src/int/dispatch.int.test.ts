import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { Ajv2020 } from "ajv/dist/2020.js";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cancelOption } from "@fastgo/domain";
import { createApp } from "../app.ts";
import { createRedis, type Redis } from "../auth/redis.ts";
import { SessionStore } from "../auth/sessions.ts";
import { authOptions } from "../auth/wiring.ts";
import { Db } from "../db/index.ts";
import { dispatchOptions } from "../dispatch/wiring.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { DbIdempotencyStore } from "../http/idempotency-db.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { mergeOptions } from "../pricing/wiring.ts";
import { readyDriver } from "./driver-ready.ts";
import { seedMerchants, startRedis, startTestDb, type TestDb } from "./harness.ts";

// GH-26 (26a): the staff routes of dispatch and incidents over HTTP, against a real database and Redis. The definers and the constraints are
// tested on their own in dispatch-db.int.test.ts; the order of the checks in dispatch.service.test.ts.

const ORIGIN = "https://gofast.example";

let testDb: TestDb;
let stopRedis: () => Promise<void>;
let redis: Redis;
let appDb: Db;
let app: NestFastifyApplication;
let ids: Awaited<ReturnType<typeof seedMerchants>>;
const q = (text: string, values: unknown[] = []) => testDb.superClient.query(text, values);
const one = async (text: string, values: unknown[] = []) => (await q(text, values)).rows[0];

beforeAll(async () => {
  testDb = await startTestDb();
  ids = await seedMerchants(testDb);
  const r = await startRedis();
  stopRedis = r.stop;
  redis = createRedis(r.url);
  appDb = new Db(testDb.url("fastgo_app"), 8);
  const deps = { db: appDb, redis, authSecret: "s".repeat(40), totpKey: Buffer.alloc(32, 6) };
  const auth = authOptions({ nodeEnv: "test", allowedOrigins: [ORIGIN] }, deps);
  const merged = mergeOptions(auth, dispatchOptions({ authSecret: "s".repeat(40), db: appDb }));
  app = await createApp(
    { trustProxy: false },
    {
      ...auth,
      controllers: merged.controllers,
      providers: merged.providers,
      idempotency: new DbIdempotencyStore(appDb),
    },
  );
}, 240_000);
afterAll(async () => {
  await app?.close();
  await appDb?.close();
  redis?.disconnect();
  await stopRedis?.();
  await testDb?.stop();
});

type Res = { statusCode: number; json: () => any }; // eslint-disable-line @typescript-eslint/no-explicit-any

// The answer's body against the contract's schema for that status (RV-12): it can fail.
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
const matchesContract = (path: string, method: string, status: number, body: unknown) =>
  ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  })(body);
const post = (
  url: string,
  body: unknown,
  cookie?: string,
  extra: Record<string, string> = {},
): Promise<Res> =>
  app.inject({
    method: "POST",
    url,
    remoteAddress: "10.26.0.1",
    payload: body as object,
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN, ...extra } : {},
  }) as unknown as Promise<Res>;
const del = (url: string, cookie?: string, extra: Record<string, string> = {}): Promise<Res> =>
  app.inject({
    method: "DELETE",
    url,
    remoteAddress: "10.26.0.1",
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN, ...extra } : {},
  }) as unknown as Promise<Res>;

/** A signed-in account of a role: staff and driver, or a customer (a staff session is the fixed one). */
let phoneSeq = 0;
async function person(role: string): Promise<{ id: string; cookie: string }> {
  const customer = role === "individual" || role === "merchant";
  phoneSeq += 1;
  const id = (
    await q(
      `insert into core.accounts (kind, role, full_name, phone_e164) values ($1, $2, 'Test', $3) returning id`,
      [
        customer ? (role === "merchant" ? "merchant" : "customer") : "staff",
        role,
        customer ? `+2162266${String(1000 + phoneSeq)}` : null,
      ],
    )
  ).rows[0].id as string;
  const validFrom = (
    await q(
      "select extract(epoch from sessions_valid_from)::text as v from core.accounts where id = $1",
      [id],
    )
  ).rows[0].v as string;
  // GH-205 (DA1): a driver session is bound to an enrolled phone; one with no phone is refused (401), so the driver gets one here.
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
  return { id, cookie: await new SessionStore(redis).create(id, !customer, validFrom, driver) };
}

let seq = 0;
/** An order on the road with two parcels `in_transit`. */
async function onTheRoad(): Promise<{ order: string; parcels: string[] }> {
  seq += 1;
  const order = randomUUID();
  const recipient = randomUUID();
  await q(
    `insert into core.recipients (id, owner_company_id, name, phone_e164) values ($1, $2, 'D', '+21620000099')`,
    [recipient, ids.companyA],
  );
  await q(
    `insert into core.orders (id, tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes, pickup_address_id, recipient_id, status)
     values ($1, $2, $3, $4, 'standard', 'cashPickup', 'sender', 5000, $5, $6, 'in_transit')`,
    [
      order,
      `FG-H${String(seq).padStart(3, "0")}-0000`,
      ids.companyA,
      ids.userA,
      ids.addressA,
      recipient,
    ],
  );
  await q(
    `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 800, 'codeOrPhotoWithPosition', 1, 'in_transit'), ($1, 'small', 900, 'codeOrPhotoWithPosition', 2, 'in_transit')`,
    [order],
  );
  const parcels = (
    await q("select id from core.parcels where order_id = $1 order by position", [order])
  ).rows.map((r) => r.id as string);
  return { order, parcels };
}
const counts = async (order: string) =>
  one(
    `select (select count(*) from core.status_events where order_id = $1)::int as events,
            (select count(*) from core.loss_declarations where order_id = $1)::int as declarations,
            (select count(*) from gestion.audit_events where details->>'order_id' = $1::text)::int as audits`,
    [order],
  );
const declare = (cookie: string | undefined, parcel: string, body: unknown) =>
  post(`/v1/parcels/${parcel}/loss-declarations`, body, cookie);
const validate = (cookie: string | undefined, id: string, body: unknown) =>
  post(`/v1/loss-declarations/${id}/validate`, body, cookie);
const FROM = { from: "in_transit" };

describe("GH-26 R1 DR11: declare a loss, then someone else validates it (HTTP)", () => {
  it("DR11 declare: Ops, Agt and Log get 201; every other role, a customer and a driver get 403, and no cookie 401; nothing written for the refused", async () => {
    for (const role of ["operations", "agent", "logistics"]) {
      const { order, parcels } = await onTheRoad();
      const who = await person(role);
      const res = await declare(who.cookie, parcels[0]!, { ...FROM, reason: "introuvable" });
      expect([role, res.statusCode]).toEqual([role, 201]);
      expect(res.json()).toMatchObject({
        parcel_id: parcels[0],
        order_id: order,
        declared_by: who.id,
        reason: "introuvable",
        validated_by: null,
        validated_at: null,
      });
      expect(await one("select status from core.parcels where id = $1", [parcels[0]])).toEqual({
        status: "in_transit",
      });
    }
    const { order, parcels } = await onTheRoad();
    for (const role of [
      "admin",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ]) {
      const who = await person(role);
      const res = await declare(who.cookie, parcels[0]!, { ...FROM, reason: "x" });
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect((await declare(undefined, parcels[0]!, { ...FROM, reason: "x" })).statusCode).toBe(401);
    expect(await counts(order)).toEqual({ events: 0, declarations: 0, audits: 0 });
  });

  it("declare: a body without `reason` or `from` is 400; an unknown parcel is 404; a stale `from` is 409 staleFrom; a parcel not yet collected is 409 notLostable; nothing written", async () => {
    const { order, parcels } = await onTheRoad();
    const ops = await person("operations");
    expect((await declare(ops.cookie, parcels[0]!, { from: "in_transit" })).statusCode).toBe(400);
    expect((await declare(ops.cookie, parcels[0]!, { reason: "x" })).statusCode).toBe(400);
    expect((await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "" })).statusCode).toBe(400);
    expect(
      (await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "x", extra: 1 })).statusCode,
    ).toBe(400);
    expect((await declare(ops.cookie, "not-a-uuid", { ...FROM, reason: "x" })).statusCode).toBe(
      400,
    );
    expect((await declare(ops.cookie, randomUUID(), { ...FROM, reason: "x" })).statusCode).toBe(
      404,
    );
    const stale = await declare(ops.cookie, parcels[0]!, { from: "at_depot", reason: "x" });
    expect([stale.statusCode, stale.json().error.code, stale.json().error.fields]).toEqual([
      409,
      "STATE_CONFLICT",
      [expect.objectContaining({ name: "from", reason: "staleFrom" })],
    ]);
    await q("update core.parcels set status = 'to_collect' where id = $1", [parcels[1]]);
    const early = await declare(ops.cookie, parcels[1]!, { from: "to_collect", reason: "x" });
    expect([early.statusCode, early.json().error.fields[0].reason]).toEqual([409, "notLostable"]);
    expect(await counts(order)).toEqual({ events: 0, declarations: 0, audits: 0 });
  });

  it("replay by state: the same person declaring again gets the open declaration back (200, no new row); someone else gets 409 alreadyDeclared", async () => {
    const { order, parcels } = await onTheRoad();
    const ops = await person("operations");
    const first = await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "introuvable" });
    expect(first.statusCode).toBe(201);
    const again = await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "autre texte" });
    expect([again.statusCode, again.json().id]).toEqual([200, first.json().id]);
    expect(again.json().reason).toBe("introuvable"); // the first answer, not a second row
    const other = await declare((await person("agent")).cookie, parcels[0]!, {
      ...FROM,
      reason: "x",
    });
    expect([other.statusCode, other.json().error.fields[0].reason]).toEqual([
      409,
      "alreadyDeclared",
    ]);
    expect((await counts(order)).declarations).toBe(1);
  });

  it("R1: the person who declared cannot validate: 403 SAME_ACTOR, whatever their role, and not one row changes (declaration, parcels, order, events, audit)", async () => {
    const { order, parcels } = await onTheRoad();
    const ops = await person("operations");
    const declared = (
      await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "introuvable" })
    ).json();
    const before = await counts(order);
    const res = await validate(ops.cookie, declared.id, FROM);
    expect([res.statusCode, res.json().error.code]).toEqual([403, "SAME_ACTOR"]);
    // B1 (supervisor, 26a round 1): the body is the contract's 403 of validateLoss, and a SAME_ACTOR body would not pass as
    // an ACCESS_DENIED one (the two bodies pin their codes).
    const path = "/v1/loss-declarations/{id}/validate";
    expect(matchesContract(path, "post", 403, res.json())).toBe(true);
    expect(
      matchesContract(path, "post", 403, { error: { ...res.json().error, code: "NOT_FOUND" } }),
    ).toBe(false);
    // even with a stale `from`: the person is checked first
    expect((await validate(ops.cookie, declared.id, { from: "at_depot" })).json().error.code).toBe(
      "SAME_ACTOR",
    );
    expect(await counts(order)).toEqual(before);
    expect(await one("select status from core.parcels where id = $1", [parcels[0]])).toEqual({
      status: "in_transit",
    });
    expect(await one("select status from core.orders where id = $1", [order])).toEqual({
      status: "in_transit",
    });
    expect(
      await one("select validated_by from core.loss_declarations where id = $1", [declared.id]),
    ).toEqual({ validated_by: null });
  });

  it("DR11 validate: only Operations. Agt and Log (who may declare), Adm, SC and the others get 403 ACCESS_DENIED, with nothing changed", async () => {
    const { order, parcels } = await onTheRoad();
    const declared = (
      await declare((await person("agent")).cookie, parcels[0]!, { ...FROM, reason: "x" })
    ).json();
    const before = await counts(order);
    for (const role of [
      "agent",
      "logistics",
      "admin",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ]) {
      const res = await validate((await person(role)).cookie, declared.id, FROM);
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect((await validate(undefined, declared.id, FROM)).statusCode).toBe(401);
    expect(await counts(order)).toEqual(before);
  });

  it("validate: a body without `from`, a malformed id are 400; an unknown declaration is 404; a stale `from` is 409 staleFrom, nothing written", async () => {
    const { order, parcels } = await onTheRoad();
    const declared = (
      await declare((await person("agent")).cookie, parcels[0]!, { ...FROM, reason: "x" })
    ).json();
    const ops = await person("operations");
    expect((await validate(ops.cookie, declared.id, {})).statusCode).toBe(400);
    expect((await validate(ops.cookie, "nope", FROM)).statusCode).toBe(400);
    expect((await validate(ops.cookie, randomUUID(), FROM)).statusCode).toBe(404);
    const before = await counts(order);
    const stale = await validate(ops.cookie, declared.id, { from: "at_depot" });
    expect([stale.statusCode, stale.json().error.fields[0].reason]).toEqual([409, "staleFrom"]);
    expect(await counts(order)).toEqual(before);
  });

  it("another Ops validates: 200, the parcel is lost, the order derives, one parcel event with the validator, the audit has both steps; again is 200 with no new event; a third person gets 409 alreadyValidated", async () => {
    const { order, parcels } = await onTheRoad();
    const declarer = await person("operations");
    const declared = (
      await declare(declarer.cookie, parcels[0]!, { ...FROM, reason: "introuvable" })
    ).json();
    const validator = await person("operations");
    const done = await validate(validator.cookie, declared.id, FROM);
    expect(done.statusCode).toBe(200);
    expect(done.json()).toMatchObject({
      id: declared.id,
      validated_by: validator.id,
      declared_by: declarer.id,
    });
    expect(done.json().validated_at).toMatch(/Z$/);
    expect((await one("select status from core.parcels where id = $1", [parcels[0]])).status).toBe(
      "lost",
    );
    expect((await one("select status from core.parcels where id = $1", [parcels[1]])).status).toBe(
      "in_transit",
    );
    expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
      "in_transit",
    );
    const events = await counts(order);
    expect(
      (
        await one(
          "select count(*)::int as n from core.status_events where subject_id = $1 and to_status = 'lost' and actor_id = $2",
          [parcels[0], validator.id],
        )
      ).n,
    ).toBe(1);
    expect(events.audits).toBe(2);
    const again = await validate(validator.cookie, declared.id, FROM);
    expect([again.statusCode, again.json().validated_at]).toEqual([200, done.json().validated_at]);
    expect(await counts(order)).toEqual(events);
    const third = await validate((await person("operations")).cookie, declared.id, FROM);
    expect([third.statusCode, third.json().error.fields[0].reason]).toEqual([
      409,
      "alreadyValidated",
    ]);
    expect(await counts(order)).toEqual(events);
  });

  it("when the other parcel was already handed over, validating the loss ends the order partially delivered (the domain's outcome), with an order event", async () => {
    const { order, parcels } = await onTheRoad();
    await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[1]]);
    const declared = (
      await declare((await person("agent")).cookie, parcels[0]!, { ...FROM, reason: "x" })
    ).json();
    expect(
      (await validate((await person("operations")).cookie, declared.id, FROM)).statusCode,
    ).toBe(200);
    expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
      "partially_delivered",
    );
    expect(
      (
        await one(
          "select count(*)::int as n from core.status_events where order_id = $1 and subject_type = 'order' and to_status = 'partially_delivered'",
          [order],
        )
      ).n,
    ).toBe(1);
  });

  it("two connections racing, both orders of arrival: two people declaring the same parcel give one 201 and one 409 (never a 500); two Ops validating give one 200 and one 409 or the same 200, and one event", async () => {
    for (const swap of [false, true]) {
      const { order, parcels } = await onTheRoad();
      const a = await person("operations");
      const b = await person("agent");
      const calls = [
        declare(a.cookie, parcels[0]!, { ...FROM, reason: "A" }),
        declare(b.cookie, parcels[0]!, { ...FROM, reason: "B" }),
      ];
      const res = await Promise.all(swap ? calls.reverse() : calls);
      expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect((await counts(order)).declarations).toBe(1);
      const id = (await one("select id from core.loss_declarations where order_id = $1", [order]))
        .id as string;
      const v1 = await person("operations");
      const v2 = await person("operations");
      const races = [validate(v1.cookie, id, FROM), validate(v2.cookie, id, FROM)];
      const out = await Promise.all(swap ? races.reverse() : races);
      expect(out.map((r) => r.statusCode).sort()).toEqual([200, 409]);
      expect(
        (
          await one(
            "select count(*)::int as n from core.status_events where subject_id = $1 and to_status = 'lost'",
            [parcels[0]],
          )
        ).n,
      ).toBe(1);
      expect(
        (await one("select status from core.parcels where id = $1", [parcels[0]])).status,
      ).toBe("lost");
    }
  });
});

describe("GH-26 R2 R501 DR10: retry goes to the depot only; found brings a lost parcel back (HTTP)", () => {
  const retry = (cookie: string | undefined, parcel: string, body: unknown) =>
    post(`/v1/parcels/${parcel}/retry`, body, cookie);
  const found = (cookie: string | undefined, parcel: string, body: unknown) =>
    post(`/v1/parcels/${parcel}/found`, body, cookie);
  const FAILED = { from: "delivery_failed" };
  async function failed(attempts: number) {
    const road = await onTheRoad();
    await q("update core.parcels set status = 'delivery_failed', attempts = $2 where id = $1", [
      road.parcels[0],
      attempts,
    ]);
    return road;
  }

  it("DR10 retry: Ops, Agt, Log and Adm get 200 and the parcel is at the depot, with its event and the staff id; SC, Dir, Cpt, Cai, the driver and a customer get 403; no cookie 401", async () => {
    for (const role of ["operations", "agent", "logistics", "admin"]) {
      const { order, parcels } = await failed(1);
      const who = await person(role);
      const res = await retry(who.cookie, parcels[0]!, FAILED);
      expect([role, res.statusCode]).toEqual([role, 200]);
      expect(res.json()).toEqual({
        id: parcels[0],
        order_id: order,
        status: "at_depot",
        attempts: 1,
      });
      expect(
        (
          await one(
            "select count(*)::int as n from core.status_events where subject_id = $1 and to_status = 'at_depot' and actor_id = $2",
            [parcels[0], who.id],
          )
        ).n,
      ).toBe(1);
      expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
        "in_transit",
      );
    }
    const { order, parcels } = await failed(1);
    const before = await counts(order);
    for (const role of [
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ]) {
      const res = await retry((await person(role)).cookie, parcels[0]!, FAILED);
      expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
    }
    expect((await retry(undefined, parcels[0]!, FAILED)).statusCode).toBe(401);
    expect(await counts(order)).toEqual(before);
    expect((await one("select status from core.parcels where id = $1", [parcels[0]])).status).toBe(
      "delivery_failed",
    );
  });

  it("R2: there is no way to ask for in_transit: a body with a target is 400, and a retry never leaves the parcel on the road", async () => {
    const { order, parcels } = await failed(1);
    const ops = await person("operations");
    const before = await counts(order);
    for (const extra of [
      { to: "in_transit" },
      { target: "in_transit" },
      { status: "in_transit" },
    ]) {
      const res = await retry(ops.cookie, parcels[0]!, { ...FAILED, ...extra });
      expect([res.statusCode, res.json().error.code]).toEqual([400, "VALIDATION_FAILED"]);
    }
    expect(await counts(order)).toEqual(before);
    expect((await retry(ops.cookie, parcels[0]!, FAILED)).json().status).toBe("at_depot");
    expect(
      (await one("select status from core.parcels where id = $1", [parcels[0]])).status,
    ).not.toBe("in_transit");
  });

  it("R501: at two failed attempts a retry is 422 RULE_REFUSED attemptsExhausted with nothing written; at one it passes; the parcel stays failed", async () => {
    const { order, parcels } = await failed(2);
    const ops = await person("operations");
    const before = await counts(order);
    const res = await retry(ops.cookie, parcels[0]!, FAILED);
    expect([res.statusCode, res.json().error.code, res.json().error.fields[0].reason]).toEqual([
      422,
      "RULE_REFUSED",
      "attemptsExhausted",
    ]);
    expect(await counts(order)).toEqual(before);
    expect((await one("select status from core.parcels where id = $1", [parcels[0]])).status).toBe(
      "delivery_failed",
    );
  });

  it("validation and state: a body without `from` or a malformed id is 400; an unknown parcel 404; a stale `from` 409 staleFrom; a parcel that did not fail 409 notRetryable; nothing written", async () => {
    const { order, parcels } = await failed(1);
    const ops = await person("operations");
    expect((await retry(ops.cookie, parcels[0]!, {})).statusCode).toBe(400);
    expect((await retry(ops.cookie, "nope", FAILED)).statusCode).toBe(400);
    expect((await retry(ops.cookie, randomUUID(), FAILED)).statusCode).toBe(404);
    const stale = await retry(ops.cookie, parcels[0]!, { from: "in_transit" });
    expect([stale.statusCode, stale.json().error.fields[0].reason]).toEqual([409, "staleFrom"]);
    const road = await retry(ops.cookie, parcels[1]!, { from: "in_transit" });
    expect([road.statusCode, road.json().error.fields[0].reason]).toEqual([409, "notRetryable"]);
    expect((await counts(order)).events).toBe(0);
  });

  it("replay by state: a second retry answers 200 with the same body and writes no second event", async () => {
    const { order, parcels } = await failed(1);
    const ops = await person("operations");
    const first = await retry(ops.cookie, parcels[0]!, FAILED);
    const events = await counts(order);
    const again = await retry(ops.cookie, parcels[0]!, FAILED);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await counts(order)).toEqual(events);
  });

  it("two connections retrying at once, both orders: one moves the parcel, the other replays; exactly one event", async () => {
    for (const swap of [false, true]) {
      const { parcels } = await failed(1);
      const a = await person("operations");
      const b = await person("agent");
      const calls = [retry(a.cookie, parcels[0]!, FAILED), retry(b.cookie, parcels[0]!, FAILED)];
      const res = await Promise.all(swap ? calls.reverse() : calls);
      expect(res.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(
        (
          await one(
            "select count(*)::int as n from core.status_events where subject_id = $1 and to_status = 'at_depot'",
            [parcels[0]],
          )
        ).n,
      ).toBe(1);
    }
  });

  it("found: Ops and Adm (depot work) bring a lost parcel back to at_depot; a final order stays final; Agt too; SC is 403; a parcel that is not lost is 409 notLost", async () => {
    for (const role of ["operations", "admin", "agent"]) {
      const { order, parcels } = await onTheRoad();
      await q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
      await q("update core.parcels set status = 'handed_over' where id = $1", [parcels[1]]);
      await q("update core.orders set status = 'partially_delivered' where id = $1", [order]);
      const res = await found((await person(role)).cookie, parcels[0]!, { from: "lost" });
      expect([role, res.statusCode, res.json().status]).toEqual([role, 200, "at_depot"]);
      expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
        "partially_delivered",
      );
    }
    const { parcels } = await onTheRoad();
    await q("update core.parcels set status = 'lost' where id = $1", [parcels[0]]);
    expect(
      (await found((await person("customer_service")).cookie, parcels[0]!, { from: "lost" }))
        .statusCode,
    ).toBe(403);
    const no = await found((await person("operations")).cookie, parcels[1]!, {
      from: "in_transit",
    });
    expect([no.statusCode, no.json().error.fields[0].reason]).toEqual([409, "notLost"]);
  });
});

describe("GH-26 R3 R501 R502 DR10: return, with a reason, at any attempt count (HTTP)", () => {
  const ret = (cookie: string | undefined, parcel: string, body: unknown) =>
    post(`/v1/parcels/${parcel}/return`, body, cookie);
  async function at(status: string, attempts: number) {
    const road = await onTheRoad();
    // R5: the status first (the trigger counts the move), then the count the case needs.
    await q("update core.parcels set status = $2 where id = $1", [road.parcels[0], status]);
    await q("update core.parcels set attempts = $2 where id = $1", [road.parcels[0], attempts]);
    return road;
  }

  it("DR10 return: Ops, Agt, Log and Adm get 200 `returning`; SC, Dir, Cpt, Cai, the driver and a customer get 403; no cookie 401; nothing written for the refused", async () => {
    for (const role of ["operations", "agent", "logistics", "admin"]) {
      const { parcels } = await at("delivery_failed", 1);
      const res = await ret((await person(role)).cookie, parcels[0]!, {
        from: "delivery_failed",
        reason: "retour demandé",
      });
      expect([role, res.statusCode, res.json().status]).toEqual([role, 200, "returning"]);
    }
    const { order, parcels } = await at("delivery_failed", 1);
    const before = await counts(order);
    for (const role of [
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ]) {
      const res = await ret((await person(role)).cookie, parcels[0]!, {
        from: "delivery_failed",
        reason: "x",
      });
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    expect(
      (await ret(undefined, parcels[0]!, { from: "delivery_failed", reason: "x" })).statusCode,
    ).toBe(401);
    expect(await counts(order)).toEqual(before);
  });

  it("R501 R502: from at_depot and delivery_failed, at 0, 1, 2 and 5 attempts, the parcel goes to `returning` and the reason is stored as the event note, with no code", async () => {
    const ops = await person("operations");
    for (const status of ["delivery_failed", "at_depot"])
      for (const attempts of [0, 1, 2, 5]) {
        const { parcels } = await at(status, attempts);
        const res = await ret(ops.cookie, parcels[0]!, {
          from: status,
          reason: "adresse introuvable",
        });
        expect([status, attempts, res.statusCode, res.json().status, res.json().attempts]).toEqual([
          status,
          attempts,
          200,
          "returning",
          attempts,
        ]);
        expect(
          await one(
            "select reason_code, reason_note from core.status_events where subject_id = $1 and to_status = 'returning'",
            [parcels[0]],
          ),
        ).toEqual({ reason_code: null, reason_note: "adresse introuvable" });
      }
  });

  it("validation and state: no reason, an empty reason or no `from` is 400; a stale `from` 409 staleFrom; a parcel on the road 409 notReturnable; nothing written", async () => {
    const { order, parcels } = await at("delivery_failed", 1);
    const ops = await person("operations");
    for (const body of [
      { from: "delivery_failed" },
      { from: "delivery_failed", reason: "" },
      { reason: "x" },
    ])
      expect([JSON.stringify(body), (await ret(ops.cookie, parcels[0]!, body)).statusCode]).toEqual(
        [JSON.stringify(body), 400],
      );
    const stale = await ret(ops.cookie, parcels[0]!, { from: "at_depot", reason: "x" });
    expect([stale.statusCode, stale.json().error.fields[0].reason]).toEqual([409, "staleFrom"]);
    const road = await ret(ops.cookie, parcels[1]!, { from: "in_transit", reason: "x" });
    expect([road.statusCode, road.json().error.fields[0].reason]).toEqual([409, "notReturnable"]);
    expect(
      (await ret(ops.cookie, randomUUID(), { from: "delivery_failed", reason: "x" })).statusCode,
    ).toBe(404);
    expect((await counts(order)).events).toBe(0);
  });

  it("replay by state: a second return answers 200 with the same body and writes no second event", async () => {
    const { order, parcels } = await at("at_depot", 0);
    const ops = await person("operations");
    const body = { from: "at_depot", reason: "demande de l'expéditeur" };
    const first = await ret(ops.cookie, parcels[0]!, body);
    const events = await counts(order);
    const again = await ret(ops.cookie, parcels[0]!, body);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect(await counts(order)).toEqual(events);
  });
});

describe("GH-26 R4 B1 DR08: assign and unassign a pickup (HTTP)", () => {
  const key = () => ({ "idempotency-key": randomUUID() });
  const assign = (cookie: string | undefined, body: unknown, k: Record<string, string> = key()) =>
    post("/v1/dispatch/assignments", body, cookie, k);
  const unassign = (cookie: string | undefined, mission: string, from: string, k = key()) =>
    del(`/v1/dispatch/assignments?mission_id=${mission}&from=${from}`, cookie, k);
  let driver: { id: string; cookie: string };
  async function confirmed(): Promise<string> {
    const { order } = await onTheRoad();
    // GH-290 R302: the pickup délégation is part of the order
    await q(
      "update core.orders set status = 'confirmed', departure_zone_id = (select id from core.zones where active order by name limit 1) where id = $1",
      [order],
    );
    await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
    return order;
  }
  const missions = async (order: string) =>
    (await q("select id, status, end_reason from core.missions where order_id = $1", [order])).rows;
  const events = async (order: string) =>
    (await one("select count(*)::int as n from core.status_events where order_id = $1", [order]))
      .n as number;
  async function withMission(status: "proposed" | "accepted" | "arrived") {
    const order = await confirmed();
    const ops = await person("operations");
    const res = await assign(ops.cookie, { order_id: order, driver_id: driver.id });
    expect(res.statusCode).toBe(201);
    const mission = res.json().mission_id as string;
    if (status !== "proposed") {
      await q(
        "update core.missions set status = $2, accepted_at = $4, arrived_at = $3 where id = $1",
        [
          mission,
          status,
          status === "arrived" ? "2026-12-30T10:00:00Z" : null,
          "2026-12-30T09:00:00Z",
        ],
      );
      await q("update core.orders set status = 'assigned' where id = $1", [order]);
    }
    return { order, mission, ops };
  }
  beforeAll(async () => {
    driver = await person("driver");
    await readyDriver(q, driver.id); // GH-290 R302: zones, papers and presence
  });

  it("DR08: Log, Ops and Adm get 201 with a `proposed` mission; Agt, SC, Dir, Cpt, Cai, the driver and a customer get 403; no cookie 401; nothing written for the refused", async () => {
    for (const role of ["logistics", "operations", "admin"]) {
      const order = await confirmed();
      const res = await assign((await person(role)).cookie, {
        order_id: order,
        driver_id: driver.id,
      });
      expect([role, res.statusCode]).toEqual([role, 201]);
      expect(res.json()).toEqual({
        mission_id: expect.any(String),
        order_id: order,
        driver_id: driver.id,
        kind: "pickup",
        status: "proposed",
        via: "app",
        expires_at: expect.stringMatching(/Z$/), // GH-296 (R303, G-32): the end of the offer
      });
    }
    const order = await confirmed();
    for (const role of [
      "agent",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ]) {
      const res = await assign((await person(role)).cookie, {
        order_id: order,
        driver_id: driver.id,
      });
      expect([role, res.statusCode]).toEqual([role, 403]);
    }
    expect((await assign(undefined, { order_id: order, driver_id: driver.id })).statusCode).toBe(
      401,
    );
    expect(await missions(order)).toEqual([]);
  });

  it("the same key and body answers the first answer again with one mission and one event; the same key with another body is 409 KEY_REUSED", async () => {
    const order = await confirmed();
    const ops = await person("operations");
    const k = key();
    const body = { order_id: order, driver_id: driver.id };
    const first = await assign(ops.cookie, body, k);
    const again = await assign(ops.cookie, body, k);
    expect([again.statusCode, again.json()]).toEqual([201, first.json()]);
    expect(await missions(order)).toHaveLength(1);
    expect(await events(order)).toBe(1);
    const other = await assign(ops.cookie, { ...body, driver_id: (await person("driver")).id }, k);
    expect([other.statusCode, other.json().error.code]).toEqual([409, "KEY_REUSED"]);
  });

  it("validation and state: a missing key, a body that is not valid, an unknown order are 400/404; a person who is no driver is 422 notADriver; an order that is not `confirmed` 409 notAssignable; an active mission 409 alreadyAssigned", async () => {
    const order = await confirmed();
    const ops = await person("operations");
    expect(
      (await assign(ops.cookie, { order_id: order, driver_id: driver.id }, {})).statusCode,
    ).toBe(400);
    for (const body of [
      {},
      { order_id: order },
      { order_id: "nope", driver_id: driver.id },
      { order_id: order, driver_id: driver.id, x: 1 },
    ])
      expect([JSON.stringify(body), (await assign(ops.cookie, body)).statusCode]).toEqual([
        JSON.stringify(body),
        400,
      ]);
    expect(
      (await assign(ops.cookie, { order_id: randomUUID(), driver_id: driver.id })).statusCode,
    ).toBe(404);
    const notDriver = await assign(ops.cookie, {
      order_id: order,
      driver_id: (await person("agent")).id,
    });
    expect([
      notDriver.statusCode,
      notDriver.json().error.code,
      notDriver.json().error.fields[0],
    ]).toEqual([
      422,
      "RULE_REFUSED",
      expect.objectContaining({ name: "driver_id", reason: "notADriver" }),
    ]);
    const received = await confirmed();
    await q("update core.orders set status = 'received' where id = $1", [received]);
    const na = await assign(ops.cookie, { order_id: received, driver_id: driver.id });
    expect([na.statusCode, na.json().error.fields[0].reason]).toEqual([409, "notAssignable"]);
    expect((await assign(ops.cookie, { order_id: order, driver_id: driver.id })).statusCode).toBe(
      201,
    );
    const second = await assign(ops.cookie, { order_id: order, driver_id: driver.id });
    expect([second.statusCode, second.json().error.fields[0].reason]).toEqual([
      409,
      "alreadyAssigned",
    ]);
    expect(await missions(order)).toHaveLength(1);
  });

  it("B1: two requests assigning the same order at once, both orders: one 201 and one 409 alreadyAssigned, one mission, never a 500", async () => {
    for (const swap of [false, true]) {
      const order = await confirmed();
      const a = await person("operations");
      const b = await person("logistics");
      const calls = [
        assign(a.cookie, { order_id: order, driver_id: driver.id }),
        assign(b.cookie, { order_id: order, driver_id: driver.id }),
      ];
      const res = await Promise.all(swap ? calls.reverse() : calls);
      expect(res.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      const lost = res.find((r) => r.statusCode === 409)!;
      expect(lost.json().error.fields[0].reason).toBe("alreadyAssigned");
      expect(await missions(order)).toHaveLength(1);
      expect(await events(order)).toBe(1);
    }
  });

  it("DELETE a `proposed` mission: 200 `withdrawn`, the order stays `confirmed`; the same key again answers the same; the order can be assigned again", async () => {
    const { order, mission, ops } = await withMission("proposed");
    const k = key();
    const res = await unassign(ops.cookie, mission, "proposed", k);
    expect([res.statusCode, res.json()]).toEqual([
      200,
      {
        mission_id: mission,
        order_id: order,
        status: "finished",
        end_reason: "withdrawn",
        order_status: "confirmed",
      },
    ]);
    const events1 = await events(order);
    const again = await unassign(ops.cookie, mission, "proposed", k);
    expect([again.statusCode, again.json()]).toEqual([200, res.json()]);
    expect(await events(order)).toBe(events1);
    expect((await one("select status from core.orders where id = $1", [order])).status).toBe(
      "confirmed",
    );
    expect((await assign(ops.cookie, { order_id: order, driver_id: driver.id })).statusCode).toBe(
      201,
    );
  });

  it("B2 R3: DELETE with `reason` stores it as the note of the mission event (and of the order event when the order moves); 501 characters is 400, nothing written", async () => {
    const notes = async (order: string) =>
      (
        await q(
          "select subject_type, reason_note from core.status_events where order_id = $1 and to_status in ('finished', 'confirmed') and from_status is not null order by subject_type",
          [order],
        )
      ).rows;
    const p = await withMission("proposed");
    const res = await del(
      `/v1/dispatch/assignments?mission_id=${p.mission}&from=proposed&reason=${encodeURIComponent("erreur de livreur")}`,
      p.ops.cookie,
      key(),
    );
    expect(res.statusCode).toBe(200);
    expect(await notes(p.order)).toEqual([
      { subject_type: "mission", reason_note: "erreur de livreur" },
    ]);
    const a = await withMission("accepted");
    expect(
      (
        await del(
          `/v1/dispatch/assignments?mission_id=${a.mission}&from=accepted&reason=panne`,
          a.ops.cookie,
          key(),
        )
      ).statusCode,
    ).toBe(200);
    expect(await notes(a.order)).toEqual([
      { subject_type: "mission", reason_note: "panne" },
      { subject_type: "order", reason_note: "panne" },
    ]);
    const n = await withMission("proposed");
    const before = [await missions(n.order), await events(n.order)];
    const bad = await del(
      `/v1/dispatch/assignments?mission_id=${n.mission}&from=proposed&reason=${"x".repeat(501)}`,
      n.ops.cookie,
      key(),
    );
    expect(bad.statusCode).toBe(400);
    expect([await missions(n.order), await events(n.order)]).toEqual(before);
  });

  it("DELETE an `accepted` or `arrived` mission: `driverRemoved`, the order goes back to `confirmed`; an arrived driver no longer makes the cancel fee apply (PROVISIONAL)", async () => {
    for (const from of ["accepted", "arrived"] as const) {
      const { order, mission, ops } = await withMission(from);
      if (from === "arrived")
        expect(cancelOption({ status: "assigned" }, { arrivedAt: "2026-12-30T10:00:00Z" })).toBe(
          "withFee",
        );
      const res = await unassign(ops.cookie, mission, from);
      expect([from, res.statusCode, res.json().end_reason, res.json().order_status]).toEqual([
        from,
        200,
        "driverRemoved",
        "confirmed",
      ]);
      const status = (await one("select status from core.orders where id = $1", [order])).status;
      expect(status).toBe("confirmed");
      expect(cancelOption({ status }, null)).toBe("free");
    }
  });

  it("DELETE refusals, nothing written: no `mission_id`, a bad id or a `from` that is not a live state is 400; an unknown mission 404; a stale `from` 409 staleFrom; a replay by state with another key answers 200 once ended; roles", async () => {
    const { order, mission, ops } = await withMission("proposed");
    const before = await events(order);
    for (const url of [
      "/v1/dispatch/assignments?from=proposed",
      "/v1/dispatch/assignments?mission_id=nope&from=proposed",
      `/v1/dispatch/assignments?mission_id=${mission}`,
      `/v1/dispatch/assignments?mission_id=${mission}&from=finished`,
    ])
      expect([url, (await del(url, ops.cookie, key())).statusCode]).toEqual([url, 400]);
    expect((await unassign(ops.cookie, randomUUID(), "proposed")).statusCode).toBe(404);
    const stale = await unassign(ops.cookie, mission, "accepted");
    expect([stale.statusCode, stale.json().error.fields[0].reason]).toEqual([409, "staleFrom"]);
    for (const role of [
      "agent",
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ])
      expect([
        role,
        (await unassign((await person(role)).cookie, mission, "proposed")).statusCode,
      ]).toEqual([role, 403]);
    expect((await unassign(undefined, mission, "proposed")).statusCode).toBe(401);
    expect(await events(order)).toBe(before);
    expect((await unassign(ops.cookie, mission, "proposed")).statusCode).toBe(200);
    const later = await unassign(ops.cookie, mission, "proposed");
    expect([later.statusCode, later.json().end_reason]).toEqual([200, "withdrawn"]);
  });

  it("R4: the missions of one order never exceed one active pickup, whatever the sequence of assign and unassign", async () => {
    const order = await confirmed();
    const ops = await person("operations");
    for (let i = 0; i < 3; i += 1) {
      const a = await assign(ops.cookie, { order_id: order, driver_id: driver.id });
      expect(a.statusCode).toBe(201);
      expect((await unassign(ops.cookie, a.json().mission_id, "proposed")).statusCode).toBe(200);
    }
    const rows = await missions(order);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === "finished" && r.end_reason === "withdrawn")).toBe(true);
  });
});

describe("GH-26 B2 R7 DR10: reschedule a failed pickup (HTTP)", () => {
  const resched = (cookie: string | undefined, order: string, body: unknown) =>
    post(`/v1/orders/${order}/reschedule`, body, cookie);
  const hours = (h: number, now = Date.now()) => new Date(now + h * 3_600_000).toISOString();
  // One clock read for both ends: with two, an "empty" slot(24, 24) could last 1 ms and be accepted.
  const slot = (a: number, b: number) => {
    const now = Date.now();
    return { start_at: hours(a, now), end_at: hours(b, now) };
  };
  const FAILED = "pickup_failed";
  async function failedPickup(delivery?: { start_at: string; end_at: string }): Promise<string> {
    const { order } = await onTheRoad();
    await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
    await q(
      "update core.orders set status = 'pickup_failed', service = $2, pickup_slot_start = $3, pickup_slot_end = $4, delivery_slot_start = $5, delivery_slot_end = $6 where id = $1",
      [
        order,
        delivery ? "scheduled" : "standard",
        hours(-5),
        hours(-3),
        delivery?.start_at ?? null,
        delivery?.end_at ?? null,
      ],
    );
    return order;
  }
  const row = async (order: string) =>
    one(
      "select status, pickup_slot_start, pickup_slot_end, (select count(*)::int from core.status_events where order_id = $1) as events from core.orders where id = $1",
      [order],
    );

  it("DR10: Ops, Agt, Log and Adm get 200 `confirmed` with the new window and one event; SC, Dir, Cpt, Cai, the driver and a customer get 403; no cookie 401; nothing written for the refused", async () => {
    for (const role of ["operations", "agent", "logistics", "admin"]) {
      const order = await failedPickup();
      const who = await person(role);
      const body = { from: FAILED, slot: slot(24, 26) };
      const res = await resched(who.cookie, order, body);
      expect([role, res.statusCode]).toEqual([role, 200]);
      expect(res.json()).toEqual({ id: order, status: "confirmed", pickup_slot: body.slot });
      expect(await row(order)).toMatchObject({ status: "confirmed", events: 1 });
      expect(
        (
          await one(
            "select count(*)::int as n from core.status_events where order_id = $1 and actor_id = $2 and from_status = 'pickup_failed' and to_status = 'confirmed'",
            [order, who.id],
          )
        ).n,
      ).toBe(1);
    }
    const order = await failedPickup();
    const before = await row(order);
    for (const role of [
      "customer_service",
      "management",
      "accountant",
      "cashier",
      "driver",
      "individual",
    ])
      expect([
        role,
        (await resched((await person(role)).cookie, order, { from: FAILED, slot: slot(24, 26) }))
          .statusCode,
      ]).toEqual([role, 403]);
    expect((await resched(undefined, order, { from: FAILED, slot: slot(24, 26) })).statusCode).toBe(
      401,
    );
    expect(await row(order)).toEqual(before);
  });

  it("R7: a window already over is 422 slotPast, empty or reversed slotEndBeforeStart, a scheduled order whose pickup starts where the delivery slot ends slotAfterDelivery, zero rows changed; one minute before the end is 200", async () => {
    const delivery = slot(48, 50);
    const scheduled = await failedPickup(delivery);
    const plain = await failedPickup();
    const ops = await person("operations");
    const refused: [string, ReturnType<typeof slot>, string][] = [
      [plain, slot(-2, -1), "slotPast"],
      [plain, slot(24, 24), "slotEndBeforeStart"],
      [plain, slot(26, 24), "slotEndBeforeStart"],
      [scheduled, { start_at: delivery.end_at, end_at: hours(52) }, "slotAfterDelivery"],
      [scheduled, slot(51, 52), "slotAfterDelivery"],
    ];
    for (const [order, w, reason] of refused) {
      const before = await row(order);
      const res = await resched(ops.cookie, order, { from: FAILED, slot: w });
      expect([res.statusCode, res.json().error.code, res.json().error.fields]).toEqual([
        422,
        "RULE_REFUSED",
        [{ name: "slot", reason }],
      ]);
      expect(await row(order)).toEqual(before);
    }
    const edge = {
      start_at: new Date(Date.parse(delivery.end_at) - 60_000).toISOString(),
      end_at: hours(52),
    };
    expect((await resched(ops.cookie, scheduled, { from: FAILED, slot: edge })).statusCode).toBe(
      200,
    );
  });

  it("validation and state: no `slot`, a `from` other than pickup_failed or an extra field is 400; an unknown order 404; an order that is not pickup_failed 409 staleFrom, nothing written; a second call with the same window is a replay: 200, no second event; another window is 409", async () => {
    const order = await failedPickup();
    const ops = await person("operations");
    for (const body of [
      { from: FAILED },
      { slot: slot(24, 26) },
      { from: "confirmed", slot: slot(24, 26) },
      { from: FAILED, slot: slot(24, 26), x: 1 },
    ])
      expect([
        JSON.stringify(body).slice(0, 30),
        (await resched(ops.cookie, order, body)).statusCode,
      ]).toEqual([JSON.stringify(body).slice(0, 30), 400]);
    expect(
      (await resched(ops.cookie, randomUUID(), { from: FAILED, slot: slot(24, 26) })).statusCode,
    ).toBe(404);
    const body = { from: FAILED, slot: slot(24, 26) };
    const first = await resched(ops.cookie, order, body);
    expect(first.statusCode).toBe(200);
    const events = (await row(order)).events;
    const again = await resched(ops.cookie, order, body);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    expect((await row(order)).events).toBe(events);
    const other = await resched(ops.cookie, order, { from: FAILED, slot: slot(30, 32) });
    expect([other.statusCode, other.json().error.fields[0].reason]).toEqual([409, "staleFrom"]);
    const received = await failedPickup();
    await q("update core.orders set status = 'received' where id = $1", [received]);
    expect((await resched(ops.cookie, received, body)).statusCode).toBe(409);
  });

  it("B2 R3: the optional reason is stored as the note of the event (no reason: NULL); 501 characters or a NUL is 400, nothing written", async () => {
    const ops = await person("operations");
    const note = async (order: string) =>
      (
        await one(
          "select reason_note from core.status_events where order_id = $1 and to_status = 'confirmed'",
          [order],
        )
      )?.reason_note;
    const withReason = await failedPickup();
    const res = await resched(ops.cookie, withReason, {
      from: FAILED,
      slot: slot(24, 26),
      reason: "client absent, rappelé",
    });
    expect(res.statusCode).toBe(200);
    expect(await note(withReason)).toBe("client absent, rappelé");
    const without = await failedPickup();
    expect(
      (await resched(ops.cookie, without, { from: FAILED, slot: slot(24, 26) })).statusCode,
    ).toBe(200);
    expect(await note(without)).toBeNull();
    for (const reason of ["x".repeat(501), "", "a\u0000b"]) {
      const order = await failedPickup();
      const before = await row(order);
      const bad = await resched(ops.cookie, order, { from: FAILED, slot: slot(24, 26), reason });
      expect([reason.length, bad.statusCode, bad.json().error.code]).toEqual([
        reason.length,
        400,
        "VALIDATION_FAILED",
      ]);
      expect(await row(order)).toEqual(before);
    }
    const max = await failedPickup();
    expect(
      (
        await resched(ops.cookie, max, {
          from: FAILED,
          slot: slot(24, 26),
          reason: "x".repeat(500),
        })
      ).statusCode,
    ).toBe(200);
  });

  it("supervisor ruling: a scheduled order whose stored delivery slot is over is 422 slotInvalid on `service.slot`, zero rows changed", async () => {
    const ops = await person("operations");
    const order = await failedPickup(slot(-4, -1));
    const before = await row(order);
    const res = await resched(ops.cookie, order, { from: FAILED, slot: slot(1, 2) });
    expect([res.statusCode, res.json().error.fields]).toEqual([
      422,
      [{ name: "service.slot", reason: "slotInvalid" }],
    ]);
    expect(await row(order)).toEqual(before);
  });
});

describe("GH-26 S3 RV-03: a walk through the staff moves on a three-parcel order, checking the order after each step (HTTP)", () => {
  const move = (cookie: string, parcel: string, kind: "retry" | "return" | "found", body: object) =>
    post(`/v1/parcels/${parcel}/${kind}`, body, cookie);
  const orderStatus = async (order: string) =>
    (await one("select status from core.orders where id = $1", [order])).status as string;
  const parcelStatus = async (parcel: string) =>
    (await one("select status from core.parcels where id = $1", [parcel])).status as string;
  const orderEvents = async (order: string) =>
    (
      await q(
        "select from_status, to_status from core.status_events where order_id = $1 and subject_type = 'order' order by seq",
        [order],
      )
    ).rows;

  it("retry, return, declare + validate, found, then a loss that ends the order partially delivered, and found again on the final order", async () => {
    const { order } = await onTheRoad();
    await q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status) values ($1, 'small', 700, 'codeOrPhotoWithPosition', 3, 'in_transit')`,
      [order],
    );
    const [p1, p2, p3] = (
      await q("select id from core.parcels where order_id = $1 order by position", [order])
    ).rows.map((r) => r.id as string) as [string, string, string];
    const ops = await person("operations");
    const ops2 = await person("operations");
    const lose = async (parcel: string, from: string) => {
      const d = await declare(ops.cookie, parcel, { from, reason: "introuvable" });
      expect(d.statusCode).toBe(201);
      const v = await validate(ops2.cookie, d.json().id, { from });
      expect(v.statusCode).toBe(200);
    };

    // 1. P1 failed on the road (the driver's move, written here), staff retry: P1 at the depot, the order stays on the road
    await q("update core.parcels set status = 'delivery_failed' where id = $1", [p1]);
    expect((await move(ops.cookie, p1, "retry", { from: "delivery_failed" })).statusCode).toBe(200);
    expect([await parcelStatus(p1), await orderStatus(order)]).toEqual(["at_depot", "in_transit"]);

    // 2. staff send P1 back: returning, the order still on the road (not every parcel is final)
    expect(
      (await move(ops.cookie, p1, "return", { from: "at_depot", reason: "refusé" })).statusCode,
    ).toBe(200);
    expect([await parcelStatus(p1), await orderStatus(order)]).toEqual(["returning", "in_transit"]);

    // 3. P2 declared then validated lost: the order is still on the road (P1 returning, P3 in transit)
    await lose(p2, "in_transit");
    expect([await parcelStatus(p2), await orderStatus(order)]).toEqual(["lost", "in_transit"]);

    // 4. P2 found: back at the depot, the order unchanged
    expect((await move(ops.cookie, p2, "found", { from: "lost" })).statusCode).toBe(200);
    expect([await parcelStatus(p2), await orderStatus(order)]).toEqual(["at_depot", "in_transit"]);
    expect(await orderEvents(order)).toEqual([]);

    // 5. P1 reaches the sender (returned) and P3 is handed over (driver moves, written here); P2 is lost again by staff:
    //    every parcel is final, one handed over → the order is partially_delivered, with one order event
    await q("update core.parcels set status = 'returned' where id = $1", [p1]);
    await q("update core.parcels set status = 'handed_over' where id = $1", [p3]);
    await lose(p2, "at_depot");
    expect(await orderStatus(order)).toBe("partially_delivered");
    expect(await orderEvents(order)).toEqual([
      { from_status: "in_transit", to_status: "partially_delivered" },
    ]);

    // 6. P2 found after the order ended: the parcel is back at the depot, the final order stays final (H4), no order event
    expect((await move(ops.cookie, p2, "found", { from: "lost" })).statusCode).toBe(200);
    expect([await parcelStatus(p2), await orderStatus(order)]).toEqual([
      "at_depot",
      "partially_delivered",
    ]);
    expect(await orderEvents(order)).toHaveLength(1);
  });
});

describe("GH-26 round 1 (reviewer S2): every staff reason has the same cap, 1 to 500 characters, and no NUL (HTTP)", () => {
  it("declare and return: 501 characters or a NUL is 400 VALIDATION_FAILED and nothing is written; 500 passes", async () => {
    const ops = await person("operations");
    for (const reason of ["x".repeat(501), "a\u0000b"]) {
      const { order, parcels } = await onTheRoad();
      const before = await counts(order);
      const d = await declare(ops.cookie, parcels[0]!, { ...FROM, reason });
      expect([reason.length, d.statusCode, d.json().error.code]).toEqual([
        reason.length,
        400,
        "VALIDATION_FAILED",
      ]);
      await q("update core.parcels set status = 'at_depot' where id = $1", [parcels[1]]);
      const r = await post(
        `/v1/parcels/${parcels[1]}/return`,
        { from: "at_depot", reason },
        ops.cookie,
      );
      expect([reason.length, r.statusCode]).toEqual([reason.length, 400]);
      expect(await counts(order)).toEqual(before);
    }
    const { parcels } = await onTheRoad();
    expect(
      (await declare(ops.cookie, parcels[0]!, { ...FROM, reason: "x".repeat(500) })).statusCode,
    ).toBe(201);
  });
});

// ---- GH-290 (T14, BO-06, BO-07, R301, R302, R304): the driver is checked, a phone assignment is accepted at once ----------------------------

const sendJson = (method: "GET" | "PATCH", url: string, cookie?: string, body?: unknown) =>
  app.inject({
    method,
    url,
    remoteAddress: "10.26.0.2",
    payload: body as object | undefined,
    headers: cookie ? { cookie: `session=${cookie}`, origin: ORIGIN } : {},
  }) as unknown as Promise<Res>;

describe("T14 GH-290 R301 R302 R304 BO-07: assign with the rules of the driver (HTTP)", () => {
  const key = () => ({ "idempotency-key": randomUUID() });
  const assign = (cookie: string, body: unknown, k: Record<string, string> = key()) =>
    post("/v1/dispatch/assignments", body, cookie, k);
  const DAY = 86_400_000;
  const dateOf = (offsetDays: number) =>
    new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Tunis" }).format(
      new Date(Date.now() + offsetDays * DAY),
    );
  let ops: { id: string; cookie: string };

  async function confirmed(extra = ""): Promise<string> {
    const { order } = await onTheRoad();
    await q(
      `update core.orders set status = 'confirmed', departure_zone_id = (select id from core.zones where active order by name limit 1) ${extra} where id = $1`,
      [order],
    );
    await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
    return order;
  }
  async function driverWith(o: Parameters<typeof readyDriver>[2] = {}) {
    const d = await person("driver");
    await readyDriver(q, d.id, o);
    return d;
  }
  const written = async (order: string) =>
    one(
      `select (select count(*) from core.missions where order_id = $1)::int as missions,
              (select count(*) from core.status_events where order_id = $1)::int as events,
              (select status from core.orders where id = $1) as status`,
      [order],
    );
  /** The refusal: 422 RULE_REFUSED on driver_id with this reason, in the contract's shape, and nothing written. */
  async function refused(body: Record<string, unknown>, order: string, reason: string) {
    const res = await assign(ops.cookie, { order_id: order, ...body });
    expect([reason, res.statusCode, res.json().error.code, res.json().error.fields]).toEqual([
      reason,
      422,
      "RULE_REFUSED",
      [{ name: "driver_id", reason }],
    ]);
    expect(matchesContract("/v1/dispatch/assignments", "post", 422, res.json())).toBe(true);
    expect(await written(order)).toEqual({ missions: 0, events: 0, status: "confirmed" });
  }
  beforeAll(async () => {
    ops = await person("operations");
  });

  it("T14 R301: an order that is not confirmed (received, assigned, in transit) is 409 notAssignable, nothing written", async () => {
    const driver = await driverWith();
    for (const status of ["received", "assigned", "in_transit"]) {
      const order = await confirmed();
      await q("update core.orders set status = $2 where id = $1", [order, status]);
      const res = await assign(ops.cookie, { order_id: order, driver_id: driver.id });
      expect([status, res.statusCode, res.json().error.fields]).toEqual([
        status,
        409,
        [{ name: "order", reason: "notAssignable" }],
      ]);
      expect((await written(order)).missions).toBe(0);
    }
  });

  it("T14 R302: insurance expired (the day before today in Africa/Tunis, or missing) is 422 insuranceExpired; today is still valid", async () => {
    const order = await confirmed();
    for (const insuranceUntil of [dateOf(-1), "2020-01-01", null]) {
      const d = await driverWith({ insuranceUntil });
      await refused({ driver_id: d.id }, order, "insuranceExpired");
    }
    const today = await driverWith({ insuranceUntil: dateOf(0), inspectionUntil: dateOf(0) });
    expect((await assign(ops.cookie, { order_id: order, driver_id: today.id })).statusCode).toBe(
      201,
    );
  });

  it("T14 R302: inspection expired or missing is 422 inspectionExpired", async () => {
    const order = await confirmed();
    for (const inspectionUntil of [dateOf(-1), null]) {
      const d = await driverWith({ inspectionUntil });
      await refused({ driver_id: d.id }, order, "inspectionExpired");
    }
  });

  it("T14 R302: a zone the driver does not cover (none, or another délégation) is 422 zoneNotCovered", async () => {
    const order = await confirmed();
    const zone = (
      await one(
        "select coalesce(o.departure_zone_id, a.zone_id) as z from core.orders o left join core.addresses a on a.id = o.pickup_address_id where o.id = $1",
        [order],
      )
    ).z as string;
    const other = (await one("select id from core.zones where active and id <> $1 limit 1", [zone]))
      .id as string;
    await refused({ driver_id: (await driverWith({ zones: [] })).id }, order, "zoneNotCovered");
    await refused(
      { driver_id: (await driverWith({ zones: [other] })).id },
      order,
      "zoneNotCovered",
    );
    const covered = await driverWith({ zones: [zone] });
    expect((await assign(ops.cookie, { order_id: order, driver_id: covered.id })).statusCode).toBe(
      201,
    );
  });

  it("T14 R302 G-40: a driver off duty is 422 offDuty (first); on duty with no request within 300 s (stale or never) is 422 notAvailable, never on duty alone", async () => {
    const order = await confirmed();
    await refused({ driver_id: (await driverWith({ onDuty: false })).id }, order, "offDuty");
    const old = new Date(Date.now() - 10 * 60_000);
    await refused({ driver_id: (await driverWith({ seen: old })).id }, order, "notAvailable");
    await refused({ driver_id: (await driverWith({ seen: null })).id }, order, "notAvailable");
    const fresh = await driverWith({ seen: new Date(Date.now() - 60_000) });
    expect((await assign(ops.cookie, { order_id: order, driver_id: fresh.id })).statusCode).toBe(
      201,
    );
  });

  it("T14 R302: with several reasons the first of the contract's order is the one answered (offDuty before zone and papers)", async () => {
    const order = await confirmed();
    const d = await driverWith({ onDuty: false, zones: [], insuranceUntil: null });
    await refused({ driver_id: d.id }, order, "offDuty");
    const e = await driverWith({ zones: [], insuranceUntil: null, inspectionUntil: null });
    await refused({ driver_id: e.id }, order, "zoneNotCovered");
  });

  it("T14 R304: a cashPickup order that takes the driver over the ceiling is 422 cashCeiling, and nothing is written (no mission, no event, the order stays confirmed)", async () => {
    const order = await confirmed(", total_millimes = 99999999");
    const d = await driverWith();
    await refused({ driver_id: d.id }, order, "cashCeiling");
    await refused({ driver_id: d.id, via: "phone" }, order, "cashCeiling");
    // the pickup leg collects only a cashPickup order: the same amount paid at the delivery is not this route's concern
    const other = await confirmed(", payment_mode = 'cashDelivery', total_millimes = 99999999");
    expect((await assign(ops.cookie, { order_id: other, driver_id: d.id })).statusCode).toBe(201);
  });

  it("T14 R304: a driver late with his cash handover is 422 cashNotRemitted, and nothing is written", async () => {
    const d = await driverWith();
    const old = await confirmed();
    const mission = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, finished_at)
         values ($1, $2, 'pickup', 'finished', 'driverRemoved', '2020-01-01', '2020-01-01', '2020-01-02') returning id`,
        [old, d.id],
      )
    ).id as string;
    const session = (
      await one(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', '2020-01-02') returning id`,
        [d.id],
      )
    ).id as string;
    await q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, 'b2b', 'freight', 5000, 5000, '2020-01-02')`,
      [session, d.id, mission, old],
    );
    const order = await confirmed();
    await refused({ driver_id: d.id }, order, "cashNotRemitted");
  });

  it("T14 BO-07: `via: phone` creates the mission accepted (accepted_at set, expires_at null) and moves the order to assigned; the events carry the staff actor, via and the reason", async () => {
    const order = await confirmed();
    const driver = await driverWith();
    const res = await assign(ops.cookie, {
      order_id: order,
      driver_id: driver.id,
      via: "phone",
      reason: "appelé à 9 h, accepte",
    });
    expect([res.statusCode, res.json()]).toEqual([
      201,
      {
        mission_id: expect.any(String),
        order_id: order,
        driver_id: driver.id,
        kind: "pickup",
        status: "accepted",
        via: "phone",
        expires_at: null,
      },
    ]);
    expect(matchesContract("/v1/dispatch/assignments", "post", 201, res.json())).toBe(true);
    expect(
      await one(
        "select status, accepted_at is not null as has_at from core.missions where id = $1",
        [res.json().mission_id],
      ),
    ).toEqual({ status: "accepted", has_at: true });
    expect((await written(order)).status).toBe("assigned");
    expect(
      (
        await q(
          `select subject_type, from_status, to_status, actor_id, via, reason_note from core.status_events where order_id = $1 order by seq`,
          [order],
        )
      ).rows,
    ).toEqual([
      {
        subject_type: "mission",
        from_status: null,
        to_status: "accepted",
        actor_id: ops.id,
        via: "phone",
        reason_note: "appelé à 9 h, accepte",
      },
      {
        subject_type: "order",
        from_status: "confirmed",
        to_status: "assigned",
        actor_id: ops.id,
        via: "phone",
        reason_note: "appelé à 9 h, accepte",
      },
    ]);
    // the phone route is refused for the same driver rules
    const stale = await driverWith({ insuranceUntil: null });
    await refused({ driver_id: stale.id, via: "phone" }, await confirmed(), "insuranceExpired");
  });

  it("T14 BO-07: without `via` the mission is proposed (via app), the order stays confirmed, one event", async () => {
    const order = await confirmed();
    const driver = await driverWith();
    const res = await assign(ops.cookie, {
      order_id: order,
      driver_id: driver.id,
      reason: "le plus proche",
    });
    expect([res.statusCode, res.json().status, res.json().via]).toEqual([201, "proposed", "app"]);
    expect(res.json().expires_at).toMatch(/Z$/); // GH-296 (R303, G-32)
    expect(await written(order)).toEqual({ missions: 1, events: 1, status: "confirmed" });
    expect(
      await one("select via, reason_note from core.status_events where order_id = $1", [order]),
    ).toEqual({ via: "app", reason_note: "le plus proche" });
  });

  it("T14 R202: the same key and body answers the same 201 again (a phone assignment too), with one mission and two events", async () => {
    const order = await confirmed();
    const driver = await driverWith();
    const k = key();
    const body = { order_id: order, driver_id: driver.id, via: "phone" };
    const first = await assign(ops.cookie, body, k);
    const again = await assign(ops.cookie, body, k);
    expect([first.statusCode, again.statusCode, again.json()]).toEqual([201, 201, first.json()]);
    expect(await written(order)).toEqual({ missions: 1, events: 2, status: "assigned" });
  });
});

// ---- R304, D8: the logistics manager approves one mission over the cash ceiling --------------------------------------------------------------

describe("T14 R304 D8: one mission approved over the cash ceiling (HTTP)", () => {
  const key = () => ({ "idempotency-key": randomUUID() });
  const assign = (cookie: string, body: unknown, k: Record<string, string> = key()) =>
    post("/v1/dispatch/assignments", body, cookie, k);
  /** Over the b2b ceiling (1 000 000 millimes) alone, the driver holding nothing. */
  const OVER = 1_500_000;
  const approval = (total: number = OVER, reason = "client régulier") => ({
    reason,
    total_millimes: total,
  });
  let boss: { id: string; cookie: string };

  async function confirmed(total = OVER): Promise<string> {
    const { order } = await onTheRoad();
    await q(
      `update core.orders set status = 'confirmed', total_millimes = $2,
              departure_zone_id = (select id from core.zones where active order by name limit 1) where id = $1`,
      [order, total],
    );
    await q("update core.parcels set status = 'to_collect' where order_id = $1", [order]);
    return order;
  }
  async function ready() {
    const d = await person("driver");
    await readyDriver(q, d.id);
    return d;
  }
  /** The driver holds `millimes` of b2b cash in an open session, collected at `at`. */
  async function holds(driverId: string, millimes: number, at = new Date().toISOString()) {
    const old = await confirmed(5000);
    const mission = (
      await one(
        `insert into core.missions (order_id, driver_id, kind, status, end_reason, offered_at, accepted_at, finished_at)
         values ($1, $2, 'pickup', 'finished', 'driverRemoved', $3, $3, $3) returning id`,
        [old, driverId, at],
      )
    ).id as string;
    const session = (
      await one(
        `insert into gestion.cash_sessions (driver_id, status, opened_at) values ($1, 'open', $2) returning id`,
        [driverId, at],
      )
    ).id as string;
    await q(
      `insert into gestion.cash_entries (session_id, driver_id, mission_id, order_id, segment, kind, expected_millimes, collected_millimes, collected_at)
       values ($1, $2, $3, $4, 'b2b', 'freight', $5, $5, $6)`,
      [session, driverId, mission, old, millimes, at],
    );
  }
  const written = async (order: string) =>
    one(
      `select (select count(*) from core.missions where order_id = $1)::int as missions,
              (select count(*) from core.status_events where order_id = $1)::int as events,
              (select count(*) from gestion.audit_events where action = 'cashCeilingApproved' and details->>'order_id' = $1::text)::int as audits`,
      [order],
    );
  const nothing = { missions: 0, events: 0, audits: 0 };
  const audits = async (order: string) =>
    (
      await q(
        `select actor_id, actor_role, action, entity, entity_id, details from gestion.audit_events
          where action = 'cashCeilingApproved' and details->>'order_id' = $1::text`,
        [order],
      )
    ).rows;
  const answer = (res: Res) => [res.statusCode, res.json().error?.fields];
  const overCeiling = [422, [{ name: "driver_id", reason: "cashCeiling" }]];
  beforeAll(async () => {
    boss = await person("logistics");
  });

  it("T14 R304 D8: logistics approves with a reason: 201, cash_approved, one audit row with the exact figures; without approval still 422 cashCeiling", async () => {
    const order = await confirmed();
    const d = await ready();
    await holds(d.id, 20_000);
    const body = { order_id: order, driver_id: d.id };
    expect(answer(await assign(boss.cookie, body))).toEqual(overCeiling);
    expect(await written(order)).toEqual(nothing);

    const res = await assign(boss.cookie, { ...body, cash_approval: approval(OVER + 20_000) });
    expect([res.statusCode, res.json().cash_approved]).toEqual([201, true]);
    expect(matchesContract("/v1/dispatch/assignments", "post", 201, res.json())).toBe(true);
    const tracking = (await one("select tracking_number from core.orders where id = $1", [order]))
      .tracking_number as string;
    expect(await audits(order)).toEqual([
      {
        actor_id: boss.id,
        actor_role: "logistics",
        action: "cashCeilingApproved",
        entity: "mission",
        entity_id: res.json().mission_id,
        details: {
          driver_id: d.id,
          order_id: order,
          tracking_number: tracking,
          via: "app",
          reason: "client régulier",
          segment: "b2b",
          held_millimes: 20_000,
          committed_millimes: 0,
          to_collect_millimes: OVER,
          ceiling_millimes: 1_000_000,
          total_millimes: OVER + 20_000,
          approved_total_millimes: OVER + 20_000,
        },
      },
    ]);
  });

  it("T14 R304 D8: the approval is used once: a replay is the same answer; after a refusal or a withdrawal a new one is needed; it lets no other driver through, and the worker offers it to nobody", async () => {
    const order = await confirmed();
    const [a, b] = [await ready(), await ready()];
    const k = key();
    const body = { order_id: order, driver_id: a.id, cash_approval: approval() };
    const first = await assign(boss.cookie, body, k);
    const again = await assign(boss.cookie, body, k);
    expect([first.statusCode, again.statusCode, again.json()]).toEqual([201, 201, first.json()]);
    expect(await written(order)).toEqual({ missions: 1, events: 1, audits: 1 });

    // withdrawn by the dispatcher
    const gone = await del(
      `/v1/dispatch/assignments?mission_id=${first.json().mission_id as string}&from=proposed`,
      boss.cookie,
      key(),
    );
    expect(gone.statusCode).toBe(200);
    for (const driver of [a, b])
      expect(answer(await assign(boss.cookie, { order_id: order, driver_id: driver.id }))).toEqual(
        overCeiling,
      );

    // refused by the driver
    const second = await assign(boss.cookie, body);
    expect(second.statusCode).toBe(201);
    await q(
      "update core.missions set status = 'refused', refusal_reason = 'trop loin' where id = $1",
      [second.json().mission_id],
    );
    expect(answer(await assign(boss.cookie, { order_id: order, driver_id: a.id }))).toEqual(
      overCeiling,
    );

    // the offer expires: the worker makes no offer to a driver over the ceiling
    const third = await assign(boss.cookie, body);
    expect(third.statusCode).toBe(201);
    const later = new Date(Date.now() + 130_000).toISOString();
    const workerDb = new Db(testDb.url("fastgo_worker"), 2);
    const run = await runOfferTimeouts(workerDb, () => new Date(later)).finally(() =>
      workerDb.close(),
    );
    // no order failed in the pass (it re-offers the orders of other tests): the missions below show this one got no offer
    expect(run.skipped).toBeUndefined();
    expect(
      (
        await q("select status from core.missions where order_id = $1 order by created_at", [order])
      ).rows.map((r) => r.status),
    ).toEqual(["finished", "refused", "expired"]);
    expect((await written(order)).audits).toBe(3);
  });

  it("T14 R304 D8 DR08: operations, admin and agent sending cash_approval get 403 with nothing written, also when the driver is not over the ceiling", async () => {
    const d = await ready();
    for (const total of [OVER, 5000]) {
      const order = await confirmed(total);
      for (const role of ["operations", "admin", "agent"]) {
        const who = await person(role);
        const res = await assign(who.cookie, {
          order_id: order,
          driver_id: d.id,
          cash_approval: approval(),
        });
        expect([role, res.statusCode, res.json().error.code]).toEqual([role, 403, "ACCESS_DENIED"]);
      }
      expect(await written(order)).toEqual(nothing);
    }
  });

  it("T14 R304 D8 RV-19: a session whose stored role is no longer logistics is refused, by the API and by the database", async () => {
    const order = await confirmed();
    const d = await ready();
    const was = await person("logistics");
    await q("update core.accounts set role = 'operations' where id = $1", [was.id]);
    const res = await assign(was.cookie, {
      order_id: order,
      driver_id: d.id,
      cash_approval: approval(),
    });
    expect([401, 403]).toContain(res.statusCode);
    // the database reads the stored role, whatever the session says
    const direct = appDb.withActor({ userId: was.id, accountId: was.id, role: "logistics" }, (tx) =>
      tx.execute(
        sql`select core.assign_mission(${order}::uuid, ${d.id}::uuid, 'confirmed', 'app', null, ${new Date().toISOString()}::timestamptz, 'x', ${OVER}::bigint)`,
      ),
    );
    await expect(direct).rejects.toMatchObject({ cause: { code: "42501" } });
    expect(await written(order)).toEqual(nothing);
  });

  it("T14 R304 D8: fastgo_app cannot call cash_offer or approve_cash_ceiling; assign_mission with a reason by operations is 42501 even under the ceiling", async () => {
    const rights = await one(
      `select has_function_privilege('fastgo_app', 'gestion.cash_offer(uuid, uuid, text, timestamptz)', 'execute') as offer,
              has_function_privilege('fastgo_app', 'gestion.approve_cash_ceiling(uuid, text, bigint, text, timestamptz)', 'execute') as approve`,
    );
    expect(rights).toEqual({ offer: false, approve: false });
    const order = await confirmed(5000);
    const d = await ready();
    const ops = await person("operations");
    const direct = appDb.withActor(
      { userId: ops.id, accountId: ops.id, role: "operations" },
      (tx) =>
        tx.execute(
          sql`select core.assign_mission(${order}::uuid, ${d.id}::uuid, 'confirmed', 'app', null, ${new Date().toISOString()}::timestamptz, 'x', 5000::bigint)`,
        ),
    );
    await expect(direct).rejects.toMatchObject({ cause: { code: "42501" } });
    expect(await written(order)).toEqual(nothing);
  });

  it("T14 R304 D8: a total above the approved one is 422 cashApprovalOutdated with nothing written; an equal one is accepted", async () => {
    const order = await confirmed();
    const d = await ready();
    await holds(d.id, 30_000);
    const body = { order_id: order, driver_id: d.id };
    const low = await assign(boss.cookie, { ...body, cash_approval: approval(OVER + 29_999) });
    expect([low.statusCode, low.json().error.code, low.json().error.fields]).toEqual([
      422,
      "RULE_REFUSED",
      [{ name: "cash_approval", reason: "cashApprovalOutdated" }],
    ]);
    expect(matchesContract("/v1/dispatch/assignments", "post", 422, low.json())).toBe(true);
    expect(await written(order)).toEqual(nothing);
    const equal = await assign(boss.cookie, { ...body, cash_approval: approval(OVER + 30_000) });
    expect([equal.statusCode, equal.json().cash_approved]).toEqual([201, true]);
  });

  it("T14 R304 D8: a late handover is still 422 cashNotRemitted with an approval, nothing written", async () => {
    const order = await confirmed();
    const d = await ready();
    await holds(d.id, 5000, "2020-01-02T00:00:00Z");
    const res = await assign(boss.cookie, {
      order_id: order,
      driver_id: d.id,
      cash_approval: approval(OVER + 5000),
    });
    expect(answer(res)).toEqual([422, [{ name: "driver_id", reason: "cashNotRemitted" }]]);
    expect(await written(order)).toEqual(nothing);
  });

  it("T14 R304 D8: an approval that is not needed is ignored: 201, no cash_approved, no audit row", async () => {
    const order = await confirmed(5000);
    const d = await ready();
    const res = await assign(boss.cookie, {
      order_id: order,
      driver_id: d.id,
      cash_approval: approval(5000),
    });
    expect(res.statusCode).toBe(201);
    expect(res.json()).not.toHaveProperty("cash_approved");
    expect((await written(order)).audits).toBe(0);
  });

  it("T14 R304 D8: a blank reason is 400, nothing written", async () => {
    const order = await confirmed();
    const d = await ready();
    for (const reason of ["", "   "]) {
      const res = await assign(boss.cookie, {
        order_id: order,
        driver_id: d.id,
        cash_approval: approval(OVER, reason),
      });
      expect([res.statusCode, res.json().error.code, res.json().error.fields[0].name]).toEqual([
        400,
        "VALIDATION_FAILED",
        "cash_approval.reason",
      ]);
    }
    expect(await written(order)).toEqual(nothing);
  });

  it("T14 R304 D8 RV-22: a total no number can hold is 400, nothing written, also under the ceiling", async () => {
    const order = await confirmed();
    const d = await ready();
    for (const total of [1e20, 1e300, 2 ** 53]) {
      const res = await assign(boss.cookie, {
        order_id: order,
        driver_id: d.id,
        cash_approval: { reason: "vu", total_millimes: total },
      });
      expect([res.statusCode, res.json().error.fields[0].name]).toEqual([
        400,
        "cash_approval.total_millimes",
      ]);
    }
    expect(await written(order)).toEqual(nothing);
  });

  it("T14 R304 D8 BO-07: by phone the approved mission is accepted and the audit row says phone", async () => {
    const order = await confirmed();
    const d = await ready();
    const res = await assign(boss.cookie, {
      order_id: order,
      driver_id: d.id,
      via: "phone",
      cash_approval: approval(),
    });
    expect([res.statusCode, res.json().status, res.json().cash_approved]).toEqual([
      201,
      "accepted",
      true,
    ]);
    expect((await audits(order)).map((r) => r.details.via)).toEqual(["phone"]);
  });

  it("T14 R304 D8: the delivery leg with COD: 422 cashCeiling without an approval, accepted with one", async () => {
    const { order } = await onTheRoad();
    await q(
      `update core.orders set payment_mode = 'account', arrival_zone_id = (select id from core.zones where active order by name limit 1),
              departure_zone_id = (select id from core.zones where active order by name limit 1) where id = $1`,
      [order],
    );
    // COD is frozen once the order is confirmed: set it on the order back at `received`
    await q("update core.orders set status = 'received' where id = $1", [order]);
    await q(
      `update core.parcels set cod_millimes = 700000, proof_level = 'codeOrAgentPhoneWithSignatureAndPhoto', status = 'at_depot' where order_id = $1`,
      [order],
    );
    await q("update core.orders set status = 'in_transit' where id = $1", [order]);
    const d = await ready();
    const body = { order_id: order, driver_id: d.id };
    expect(answer(await assign(boss.cookie, body))).toEqual(overCeiling);
    const res = await assign(boss.cookie, { ...body, cash_approval: approval(1_400_000) });
    expect([res.statusCode, res.json().kind, res.json().cash_approved]).toEqual([
      201,
      "delivery",
      true,
    ]);
    expect((await audits(order))[0]!.details).toMatchObject({
      to_collect_millimes: 1_400_000,
      total_millimes: 1_400_000,
    });
  });
});

describe("T14 GH-290 R302 DR19: the profile of a driver (HTTP)", () => {
  const profile = (id: string) => `/v1/drivers/${id}/profile`;
  let driver: { id: string; cookie: string };
  beforeAll(async () => {
    driver = await person("driver");
  });

  it("T14 DR19: GET answers empty zones and null fields for a driver never set up; an unknown id or an account that is no driver is 404", async () => {
    const log = await person("logistics");
    const res = await sendJson("GET", profile(driver.id), log.cookie);
    expect([res.statusCode, res.json()]).toEqual([
      200,
      {
        driver_id: driver.id,
        zones: [],
        licence_until: null,
        vehicle: null,
      },
    ]);
    expect(matchesContract("/v1/drivers/{id}/profile", "get", 200, res.json())).toBe(true);
    expect((await sendJson("GET", profile(randomUUID()), log.cookie)).statusCode).toBe(404);
    expect(
      (await sendJson("GET", profile((await person("agent")).id), log.cookie)).statusCode,
    ).toBe(404);
  });

  it("T14 GES-03 DR19: PATCH sets the licence, `zones` replaces the list, the same values again answer 200 with the same body; Dir and Ops read, only Log and Adm write", async () => {
    const zones = (
      await q("select id from core.zones where active order by name limit 3")
    ).rows.map((r) => r.id as string);
    const log = await person("logistics");
    // GES-03: the vehicle is shown, also of a driver with no phone (not in the drivers list); the profile never changes it
    const vehicle = {
      ...(await one(
        `insert into core.vehicles (name, kind, plate, driver_id, created_at) values ('Moto Sym', 'moto', '290 TU 1', $1, now())
         returning id, name, plate`,
        [driver.id],
      )),
    };
    const body = { zones: [zones[0], zones[1]], licence_until: "2027-02-01" };
    const first = await sendJson("PATCH", profile(driver.id), log.cookie, body);
    expect([first.statusCode, first.json()]).toEqual([
      200,
      {
        driver_id: driver.id,
        ...body,
        zones: expect.arrayContaining(body.zones as string[]),
        vehicle,
      },
    ]);
    expect(first.json().zones).toHaveLength(2);
    expect(matchesContract("/v1/drivers/{id}/profile", "patch", 200, first.json())).toBe(true);
    const again = await sendJson("PATCH", profile(driver.id), log.cookie, body);
    expect([again.statusCode, again.json()]).toEqual([200, first.json()]);
    const replaced = await sendJson("PATCH", profile(driver.id), (await person("admin")).cookie, {
      zones: [zones[2]],
    });
    expect([replaced.statusCode, replaced.json().zones, replaced.json().licence_until]).toEqual([
      200,
      [zones[2]],
      "2027-02-01",
    ]);
    const cleared = await sendJson("PATCH", profile(driver.id), log.cookie, {
      licence_until: null,
    });
    expect([cleared.json().licence_until, cleared.json().vehicle]).toEqual([null, vehicle]);
    for (const role of ["management", "operations"]) {
      const who = await person(role);
      expect([role, (await sendJson("GET", profile(driver.id), who.cookie)).statusCode]).toEqual([
        role,
        200,
      ]);
      expect([
        role,
        (await sendJson("PATCH", profile(driver.id), who.cookie, { licence_until: "2027-05-01" }))
          .statusCode,
      ]).toEqual([role, 403]);
    }
    for (const role of ["agent", "customer_service", "accountant", "cashier", "driver"])
      expect([
        role,
        (await sendJson("GET", profile(driver.id), (await person(role)).cookie)).statusCode,
      ]).toEqual([role, 403]);
  });

  it("T14 DR19: an unknown or inactive zone is 400 VALIDATION_FAILED on `zones` and changes nothing; an unknown driver is 404; an empty body, a bad date or a field of the vehicle is 400", async () => {
    const log = await person("logistics");
    const zone = (await one("select id from core.zones where active limit 1")).id as string;
    await sendJson("PATCH", profile(driver.id), log.cookie, { zones: [zone] });
    const inactive = (
      await one(
        "insert into core.zones (name, name_ar, name_en, active) values ('Zone fermée GH-290', 'منطقة مغلقة', 'Closed zone GH-290', false) returning id",
      )
    ).id as string;
    for (const zones of [[randomUUID()], [zone, inactive]]) {
      const res = await sendJson("PATCH", profile(driver.id), log.cookie, { zones });
      expect([res.statusCode, res.json().error.code, res.json().error.fields[0].name]).toEqual([
        400,
        "VALIDATION_FAILED",
        "zones",
      ]);
    }
    expect((await sendJson("GET", profile(driver.id), log.cookie)).json().zones).toEqual([zone]);
    expect(
      (await sendJson("PATCH", profile(randomUUID()), log.cookie, { zones: [zone] })).statusCode,
    ).toBe(404);
    for (const bad of [
      {},
      { licence_until: "demain" },
      { vehicle_kind: "moto" },
      { insurance_until: "2027-03-01" },
      { inspection_until: null },
    ])
      expect([
        JSON.stringify(bad),
        (await sendJson("PATCH", profile(driver.id), log.cookie, bad)).statusCode,
      ]).toEqual([JSON.stringify(bad), 400]);
  });
});
