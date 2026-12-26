/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runRecipientReturns } from "../dispatch/recipient-returns.ts";
import { account } from "./cash-seed.ts";
import { type Env, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// ZA3 (R501, R503, D2, R401 D8, DR34): the delivery attempts, the recipient's answer time, the depot keeping time and the code threshold as
// settings, asked by admin and approved by management. An order under way keeps what it was told. Real API and database; all data is fake.

const HOUR = 3_600_000;
const DEFAULTS = {
  delivery_attempts_max: 2,
  recipient_answer_hours: 24,
  depot_keeping_hours: 48,
  code_value_threshold_millimes: null,
} as const;
type Name = keyof typeof DEFAULTS;
const STRONGEST = "codeOrAgentPhoneWithSignatureAndPhoto";
const PHOTO = "codeOrPhotoWithPosition";

type Json = Record<string, any>;
type Who = { id: string; cookie: string };
type D = { id: string; bearer: string };

let env: Env;
let workerDb: Db;
let admin: Who;
let mgmt: Who;

beforeAll(async () => {
  env = await startDelivery({ merchants: true, checkout: true });
  workerDb = new Db(env.url("fastgo_worker"), 2);
  await env.q(
    `insert into core.zones (name, name_ar, name_en, governorate, area, active) values ('Gamma', 'ڨاما', 'Gamma', 'Tunis',
       ST_Multi(ST_GeomFromText('POLYGON((10 36, 10.2 36, 10.2 36.1, 10 36.1, 10 36))', 4326))::geography, true)`,
  );
  admin = await env.staff("admin");
  mgmt = await env.staff("management");
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await env?.stop();
});

// ---- the API ---------------------------------------------------------------------------------------------------------------------------
let ip = 0;
const call = async (
  method: "GET" | "POST" | "PATCH",
  url: string,
  who?: Who,
  body?: unknown,
): Promise<{ status: number; body: Json }> => {
  const res = await env.app.inject({
    method,
    url,
    remoteAddress: `10.91.0.${(ip += 1) % 250}`,
    ...(body === undefined ? {} : { payload: body as object }),
    headers: {
      origin: ORIGIN,
      ...(who ? { cookie: `session=${who.cookie}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
  });
  return { status: res.statusCode, body: res.json() as Json };
};
const ok = async (status: number, work: Promise<{ status: number; body: Json }>) => {
  const res = await work;
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
};
const refusal = (res: { status: number; body: Json }) => [
  res.status,
  res.body.error?.code,
  res.body.error?.fields?.map((f: Json) => `${f.name}:${f.reason}`),
];

// ---- the settings ------------------------------------------------------------------------------------------------------------------------
const ask = (setting: string, value: number | null, who = admin) =>
  call("POST", "/v1/setting-changes", who, { setting, value });
const approve = (id: string, who = mgmt) => call("POST", `/v1/setting-changes/${id}/approve`, who);
const setting = async (name: Name) =>
  ((await ok(200, call("GET", "/v1/settings", mgmt))).items as Json[]).find(
    (s) => s.setting === name,
  )!;
/** Asked by admin, approved by management; nothing to do when the value is already in force. */
const change = async (name: Name, value: number | null) => {
  if ((await setting(name)).value === value) return;
  await ok(200, approve((await ok(201, ask(name, value))).id as string));
};
/** The keeping time first: it is never shorter than the answer time. */
const restore = async () => {
  for (const name of [
    "delivery_attempts_max",
    "depot_keeping_hours",
    "recipient_answer_hours",
    "code_value_threshold_millimes",
  ] as const)
    await change(name, DEFAULTS[name]);
};
const stamped = (order: string) =>
  env.one(
    `select delivery_attempts_max as attempts, recipient_answer_hours as answer, depot_keeping_hours as keep,
            code_value_threshold_millimes::int as threshold from core.orders where id = $1`,
    [order],
  );

// ---- a delivery that fails ---------------------------------------------------------------------------------------------------------------
const parcel = (id: string) =>
  env.one("select status, attempts from core.parcels where id = $1", [id]);
async function fail(d: D, mission: string, parcelId: string) {
  const res = await env.event(d, mission, {
    type: "deliveryFailed",
    parcels: [
      {
        parcel_id: parcelId,
        reason_code: "recipientAbsent",
        photo_id: await env.photo(d.id, mission),
        offline_failed_attempts: 0,
      },
    ],
  });
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  const { at } = await env.one(
    "select max(occurred_at) as at from core.mission_failures where parcel_id = $1",
    [parcelId],
  );
  return (at as Date).getTime();
}
/** A one-parcel order whose delivery just failed. It takes the settings in force now. */
async function failed(o: { merchant?: boolean; cods?: number[] } = {}) {
  const d = await env.driver();
  const m = await env.arrivedWithCodes(d, 1, o);
  const parcelId = m.parcels[0]!;
  const at = await fail(d, m.mission, parcelId);
  return { order: m.order, parcelId, at };
}
const retry = async (parcelId: string) =>
  call("POST", `/v1/parcels/${parcelId}/retry`, await env.staff("operations"), {
    from: "delivery_failed",
  });
const detail = async (parcelId: string) =>
  ok(200, call("GET", `/v1/parcels/${parcelId}`, await env.staff("operations")));
/** A second or third delivery: offered, accepted, arrived, failed again. */
async function deliverAgain(order: string, parcelId: string) {
  const d = await env.driver();
  await readyDriver(env.q, d.id, { seen: env.iso() });
  const made = await ok(
    201,
    call("POST", "/v1/dispatch/assignments", await env.staff("logistics"), {
      order_id: order,
      driver_id: d.id,
    }),
  );
  const mission = made.mission_id as string;
  expect((await env.accept(d, mission)).statusCode).toBe(200);
  env.clock.now += 10 * 60_000;
  expect((await env.event(d, mission, { type: "arrived" })).statusCode).toBe(200);
  await fail(d, mission, parcelId);
}
const exhausted = async (order: string) =>
  (
    await env.one(
      "select count(*)::int as n from gestion.staff_alerts where kind = 'attemptsExhausted' and entity_id = $1",
      [order],
    )
  ).n as number;
/** What the delivery leg would collect (the offer). */
const cashOf = async (order: string) =>
  (
    await env.q(
      "select kind, amount::int as amount from core.order_cash_lines($1, 'delivery', false)",
      [order],
    )
  ).rows;
async function recipientLink(order: string) {
  const token = randomBytes(16).toString("base64url");
  await env.q(
    `insert into core.recipient_links (order_id, token_hash, locale, expires_at) values ($1, $2, 'fr', $3)`,
    [order, createHash("sha256").update(token).digest("hex"), env.iso(240 * HOUR)],
  );
  return async () => ok(200, call("GET", `/v1/recipient-links/${token}`));
}

// ---- an order through the API ------------------------------------------------------------------------------------------------------------
const PICKUP = { text: "12 Rue du Test", pin: { x: 10.05, y: 36.05 } };
const DROP = { text: "34 Avenue Fictive", pin: { x: 10.15, y: 36.05 } };
async function customer(): Promise<Who & { phone: string }> {
  const id = await account(env.testDb, "individual");
  await env.q("update core.accounts set phone_verified_at = now() where id = $1", [id]);
  const { phone } = await env.one("select phone_e164 as phone from core.accounts where id = $1", [
    id,
  ]);
  return { ...(await env.session(id)), phone: phone as string };
}
const newQuote = (who: Who, declared: number) =>
  ok(
    201,
    call("POST", "/v1/quotes", who, {
      service: "standard",
      parcel_type: "small",
      parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
      departure: PICKUP,
      arrival: DROP,
      declared_value_millimes: declared,
    }),
  );
const slot = () => ({ start_at: env.iso(24 * HOUR), end_at: env.iso(26 * HOUR) });
const placeOrder = (who: Who & { phone: string }, quote: Json, declared: number) =>
  ok(
    201,
    call("POST", "/v1/orders", who, {
      quote_id: quote.id,
      accepted_total_millimes: quote.total_millimes,
      sender: { name: "Expéditeur Test", phone: who.phone, address: PICKUP, slot: slot() },
      recipient: {
        name: "Destinataire Test",
        phone: "+21620999001",
        address: DROP,
        instructions: "",
        sms_locale: "fr",
        save: false,
      },
      parcel: {
        type: "small",
        parcels: [{ weight_g: 1000 }, { weight_g: 2000 }],
        content: "Documents",
        declared_value_millimes: declared,
        fragile: false,
        packaging: false,
      },
      service: { code: "standard" },
      payment_mode: "cashPickup",
      terms_accepted: true,
    }),
  );
const levels = async (order: string) =>
  (
    await env.q("select proof_level from core.parcels where order_id = $1 order by position", [
      order,
    ])
  ).rows.map((r) => r.proof_level as string);

describe("DR34 ZA3 the four delivery values are settings", () => {
  it("DR34 R501 R503 D2 R401: at first each is what the code had", async () => {
    for (const [name, unit, nullable] of [
      ["delivery_attempts_max", "count", false],
      ["recipient_answer_hours", "hours", false],
      ["depot_keeping_hours", "hours", false],
      ["code_value_threshold_millimes", "millimes", true],
    ] as const)
      expect(await setting(name), name).toMatchObject({ value: DEFAULTS[name], unit, nullable });
  });

  it("DR34: out of bounds, and null where a value is required, are refused and nothing is written", async () => {
    const count = () => env.one("select count(*)::int as n from gestion.setting_changes");
    const before = await count();
    for (const [name, value] of [
      ["delivery_attempts_max", 0],
      ["delivery_attempts_max", 11],
      ["delivery_attempts_max", null],
      ["recipient_answer_hours", 0],
      ["recipient_answer_hours", 721],
      ["depot_keeping_hours", 0],
      ["depot_keeping_hours", 23],
      ["depot_keeping_hours", 721],
      ["code_value_threshold_millimes", -1],
    ] as const)
      expect((await ask(name, value)).status, `${name} ${value}`).toBe(400);
    expect(await count()).toEqual(before);
  });

  it("DR34 T54: asked by admin, refused to the asker, approved by management", async () => {
    const made = await ok(201, ask("delivery_attempts_max", 3));
    expect((await approve(made.id as string, admin)).body.error?.code).toBeDefined();
    expect((await setting("delivery_attempts_max")).value).toBe(2);
    await ok(200, approve(made.id as string));
    expect((await setting("delivery_attempts_max")).value).toBe(3);
    await restore();
  });

  it("D2: an answer time longer than the keeping time is refused at the request; equal is allowed", async () => {
    const refused = [400, "VALIDATION_FAILED", ["value:invalid"]];
    expect(refusal(await ask("recipient_answer_hours", 49))).toEqual(refused);
    await change("recipient_answer_hours", 48);
    // within its own bounds, shorter than the answer time
    expect(refusal(await ask("depot_keeping_hours", 47))).toEqual(refused);
    await restore();
  });

  it("D2: two requests that cross: the second approval is 409 outdated", async () => {
    const answer = await ok(201, ask("recipient_answer_hours", 40));
    const keep = await ok(201, ask("depot_keeping_hours", 30));
    await ok(200, approve(keep.id as string));
    expect(refusal(await approve(answer.id as string))).toEqual([
      409,
      "STATE_CONFLICT",
      ["status:outdated"],
    ]);
    expect((await setting("recipient_answer_hours")).value).toBe(24);
    await restore();
  });
});

describe("R501 T18 ZA3 the delivery attempts are the order's own", () => {
  it("R501 T18: with 1, the first failure ends the tries of a new order; an older order keeps its second", async () => {
    const d = await env.driver();
    const old = await env.arrivedWithCodes(d, 1, { merchant: true, cods: [5000] });
    await change("delivery_attempts_max", 1);
    const made = await failed({ merchant: true, cods: [5000] });
    await fail(d, old.mission, old.parcels[0]!);

    expect((await stamped(old.order)).attempts).toBe(2);
    expect((await stamped(made.order)).attempts).toBe(1);
    expect(await exhausted(made.order)).toBe(1);
    expect(await exhausted(old.order)).toBe(0);
    expect(await detail(made.parcelId)).toMatchObject({
      attempts: 1,
      attempts_max: 1,
      next_action: "decideReturn",
    });
    expect(refusal(await retry(made.parcelId))).toEqual([
      422,
      "RULE_REFUSED",
      ["attempts:attemptsExhausted"],
    ]);
    expect(await detail(old.parcels[0]!)).toMatchObject({
      attempts_max: 2,
      next_action: "awaitRecipient",
    });
    expect((await retry(old.parcels[0]!)).status).toBe(200);
    expect(await cashOf(old.order)).toContainEqual({ kind: "cod", amount: 5000 });
    await restore();
  });

  it("R501 T18: with 3, a new order is retried twice; cash and the dispatch queue agree", async () => {
    await change("delivery_attempts_max", 3);
    const made = await failed({ merchant: true, cods: [7000] });
    await restore(); // the order keeps 3
    await env.q(
      "update core.orders set pickup_slot_start = $2, pickup_slot_end = $3 where id = $1",
      [made.order, env.iso(-2 * HOUR), env.iso(-HOUR)],
    );
    expect((await retry(made.parcelId)).status).toBe(200);
    await deliverAgain(made.order, made.parcelId);
    expect(await parcel(made.parcelId)).toMatchObject({ attempts: 2 });
    expect(await exhausted(made.order)).toBe(0);
    expect((await retry(made.parcelId)).status).toBe(200);
    expect(await cashOf(made.order)).toContainEqual({ kind: "cod", amount: 7000 });
    const queue = await ok(
      200,
      call("GET", "/v1/dispatch/queue?limit=100", await env.staff("logistics")),
    );
    expect((queue.items as Json[]).map((i) => i.order_id)).toContain(made.order);
    await deliverAgain(made.order, made.parcelId);
    expect(await exhausted(made.order)).toBe(1);
    expect(refusal(await retry(made.parcelId))[0]).toBe(422);
    expect(await detail(made.parcelId)).toMatchObject({ attempts: 3, attempts_max: 3 });
  });
});

describe("R503 D2 T12 ZA3 the answer and keeping times are the order's own", () => {
  it("R503 T12 D2: the recipient's offer, the staff deadline and the automatic return follow the order", async () => {
    const d = await env.driver();
    const old = await env.arrivedWithCodes(d, 1);
    await change("recipient_answer_hours", 5);
    await change("depot_keeping_hours", 72);
    const made = await failed();
    const oldAt = await fail(d, old.mission, old.parcels[0]!);
    await restore();

    expect(await stamped(old.order)).toMatchObject({ answer: 24, keep: 48 });
    expect(await stamped(made.order)).toMatchObject({ answer: 5, keep: 72 });
    for (const [order, at, answer, keep] of [
      [made.order, made.at, 5, 72],
      [old.order, oldAt, 24, 48],
    ] as const) {
      const offer = (await (await recipientLink(order))()).slot_offer;
      expect(offer.answer_by).toBe(new Date(at + answer * HOUR).toISOString());
      const last = Date.parse(offer.windows.at(-1).end_at);
      expect(last).toBeLessThanOrEqual(at + keep * HOUR);
      // the windows reach the order's keeping time, less at most the night
      expect(last).toBeGreaterThan(at + (keep - 14) * HOUR);
    }
    expect((await detail(made.parcelId)).deadline_at).toBe(
      new Date(made.at + 5 * HOUR).toISOString(),
    );
    expect((await detail(old.parcels[0]!)).deadline_at).toBe(
      new Date(oldAt + 24 * HOUR).toISOString(),
    );

    await runRecipientReturns(workerDb, () => new Date(made.at + 6 * HOUR));
    expect((await parcel(made.parcelId)).status).toBe("returning");
    expect((await parcel(old.parcels[0]!)).status).toBe("delivery_failed");

    // D2: a parcel waiting at the depot is due when its own keeping time ends
    expect((await retry(old.parcels[0]!)).status).toBe(200);
    expect((await detail(old.parcels[0]!)).deadline_at).toBe(
      new Date(oldAt + 48 * HOUR).toISOString(),
    );
  });
});

describe("R401 D8 ZA3 the code threshold is stamped on the quote", () => {
  const T = 500_000;

  it("R401 D8: strictly above asks for the code; equal does not; a quote and an order keep what they were told", async () => {
    const who = await customer();
    const before = await newQuote(who, T + 1);
    expect(before.code_value_threshold_millimes).toBeNull();
    const oldOrder = await placeOrder(who, await newQuote(who, T + 1), T + 1);
    await change("code_value_threshold_millimes", T);

    // the quote made before the change keeps none
    const kept = await ok(200, call("GET", `/v1/quotes/${before.id}`, who));
    expect(kept.code_value_threshold_millimes).toBeNull();
    const fromOld = await placeOrder(who, before, T + 1);
    expect((await stamped(fromOld.id)).threshold).toBeNull();
    expect(await levels(fromOld.id)).toEqual([PHOTO, PHOTO]);

    const above = await newQuote(who, T + 1);
    expect(above.code_value_threshold_millimes).toBe(T);
    const strong = await placeOrder(who, above, T + 1);
    expect((await stamped(strong.id)).threshold).toBe(T);
    expect(await levels(strong.id)).toEqual([STRONGEST, STRONGEST]);
    const equal = await placeOrder(who, await newQuote(who, T), T);
    expect(await levels(equal.id)).toEqual([PHOTO, PHOTO]);

    // an edit judges by the order's own threshold, not by the setting
    await change("code_value_threshold_millimes", 100);
    const staff = await env.staff("agent");
    for (const [id, expected] of [
      [oldOrder.id, PHOTO],
      [strong.id, STRONGEST],
      [equal.id, PHOTO],
    ] as const) {
      const body = { parcel: { content: "Livres" } };
      const shown = await ok(
        200,
        call("PATCH", `/v1/orders/${id}`, staff, { accepted_total_millimes: null, ...body }),
      );
      await ok(
        200,
        call("PATCH", `/v1/orders/${id}`, staff, {
          accepted_total_millimes: shown.total_millimes,
          ...body,
        }),
      );
      expect(await levels(id)).toEqual([expected, expected]);
    }
    await restore();
  });
});
