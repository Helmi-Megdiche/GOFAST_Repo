import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { bundledSpecPath } from "../http/spec.ts";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { runAutoDispatch } from "../dispatch/auto-dispatch.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { ORIGIN, startDelivery, type Env, type Res } from "./driver-delivery-setup.ts";
import { readyDriver } from "./driver-ready.ts";

// GES-09 (XA8, A07, DR07, DR08): the rounds that come back, over HTTP against a real database. The clock is a Monday at 08:00 in Tunis, at
// least a week ahead of the database's now(). Fake names, Tunisian-format fake phones.

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 00:00 in Tunis (UTC+1) of the first Monday at least a week ahead. */
const MONDAY = (() => {
  const d = new Date((Math.floor(Date.now() / DAY) + 7) * DAY);
  return d.getTime() + ((8 - d.getUTCDay()) % 7) * DAY - HOUR;
})();
/** A time of day in Tunis, `days` after that Monday. */
const at = (hour: number, days = 0) => new Date(MONDAY + days * DAY + hour * HOUR).toISOString();
const dayOf = (days = 0) => at(12, days).slice(0, 10);

let env: Env;
let worker: Db;
let logistics: { id: string; cookie: string };
let agent: { id: string; cookie: string };
let accountant: { id: string; cookie: string };
/** A driver nobody asks: the owner of the setup's throw-away delivery missions. */
let holder: string;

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
/** The body against the contract's schema of that answer (RV-12): it can fail. */
function contract(path: string, method: string, status: number, body: unknown): void {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses[String(status)]).content["application/json"].schema,
    components: spec.components,
  });
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

const call = (
  method: "GET" | "POST" | "PUT" | "DELETE",
  url: string,
  cookie?: string,
  body?: unknown,
  key?: string,
): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.26.0.1",
    payload: body as object | undefined,
    headers: {
      origin: ORIGIN,
      ...(cookie ? { cookie: `session=${cookie}` } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    },
  }) as unknown as Promise<Res>;
const refused = (res: Res, status: number, name: string, reason: string) => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  expect(res.json().fields ?? res.json().error?.fields).toEqual([{ name, reason }]);
};

async function merchant(name: string): Promise<string> {
  const res = await env.q("insert into core.companies (legal_name) values ($1) returning id", [
    name,
  ]);
  return res.rows[0].id as string;
}
let seq = 0;
/** A `confirmed` order of the merchant waiting for its pickup, its slot `from` to `to`, with `n` parcels. */
async function order(company: string, from = at(10), to: string | null = at(12), n = 1) {
  seq += 1;
  const id = async (text: string, values: unknown[]) =>
    (await env.q(`${text} returning id`, values)).rows[0].id as string;
  const address = () =>
    id(
      `insert into core.addresses (owner_company_id, line, zone_id)
       values ($1, 'Rue du Test', (select id from core.zones order by name limit 1))`,
      [company],
    );
  const recipient = await id(
    "insert into core.recipients (owner_company_id, name, phone_e164, address_id) values ($1, 'Leila Destinataire', $2, $3)",
    [company, `+2162077${1000 + seq}`, await address()],
  );
  const made = await id(
    `insert into core.orders (tracking_number, owner_company_id, created_by, service, payment_mode, freight_payer, total_millimes,
                              pickup_address_id, recipient_id, sender_name, sender_phone, pickup_slot_start, pickup_slot_end,
                              departure_zone_id, arrival_zone_id)
     values ($1, $2, $3, 'standard', 'account', 'sender', 10000, $4, $5, 'Sami Expéditeur', '+21620555000', $6, $7,
             (select id from core.zones order by name limit 1), (select id from core.zones order by name desc limit 1))`,
    [
      `FG-R${String(seq).padStart(3, "0")}-0000`,
      company,
      holder,
      await address(),
      recipient,
      from,
      to,
    ],
  );
  for (let i = 1; i <= n; i++)
    await env.q(
      `insert into core.parcels (order_id, size, weight_declared_g, proof_level, position, status, barcode)
       values ($1, 'small', 800, 'codeOrPhotoWithPosition', $2, 'to_collect', $3)`,
      [made, i, `FGP-R${String(seq).padStart(3, "0")}-${i}`],
    );
  await env.q("update core.orders set status = 'confirmed' where id = $1", [made]);
  return made;
}

const write = (companies: string[], o: Json = {}) => ({
  name: "Lac",
  weekdays: [3, 1],
  start_time: "09:00",
  company_ids: companies,
  ...o,
});
const create = (body: Json, key = randomUUID()) =>
  call("POST", "/v1/recurring-rounds", logistics.cookie, body, key);
async function made(companies: string[], o: Json = {}): Promise<Json> {
  const res = await create(write(companies, o));
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  contract("/v1/recurring-rounds", "post", 201, res.json());
  return res.json();
}
const put = (id: string, body: Json) =>
  call("PUT", `/v1/recurring-rounds/${id}`, logistics.cookie, body);
async function list(cookie = logistics.cookie): Promise<Json[]> {
  const res = await call("GET", "/v1/recurring-rounds", cookie);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  contract("/v1/recurring-rounds", "get", 200, res.json());
  return res.json().items;
}
async function due(day?: string, cookie = logistics.cookie): Promise<Json> {
  const res = await call("GET", `/v1/recurring-rounds/due${day ? `?day=${day}` : ""}`, cookie);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  contract("/v1/recurring-rounds/due", "get", 200, res.json());
  return res.json();
}
const dueIds = (item: Json) => (item.stops as Json[]).map((s) => s.order_id);
const pick = (id: string) => ({ order_id: id, leg: "pickup" });
const makeRound = (recurring: string, orders: string[], start = at(9), key = randomUUID()) =>
  call(
    "POST",
    "/v1/rounds",
    logistics.cookie,
    { name: "Lac", start_at: start, stops: orders.map(pick), recurring_round_id: recurring },
    key,
  );
async function madeRound(recurring: string, orders: string[], start = at(9)): Promise<Json> {
  const res = await makeRound(recurring, orders, start);
  expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
  contract("/v1/rounds", "post", 201, res.json());
  return res.json();
}
async function driver() {
  const d = await env.driver();
  await readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });
  return d;
}
const give = async (round: Json, driverId: string) => {
  const res = await call(
    "POST",
    `/v1/rounds/${round.id}/driver`,
    logistics.cookie,
    { driver_id: driverId, revision: round.revision },
    randomUUID(),
  );
  expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
  return res.json() as Json;
};
const auto = () => runAutoDispatch(worker, () => new Date(env.clock.now));
const missionOf = async (orderId: string) =>
  (await env.q("select id, driver_id, status from core.missions where order_id = $1", [orderId]))
    .rows[0] as Json | undefined;
const queueItem = async (orderId: string) => {
  const res = await call("GET", "/v1/dispatch/queue?limit=100", logistics.cookie);
  expect(res.statusCode).toBe(200);
  return (res.json().items as Json[]).find((i) => i.order_id === orderId);
};
const audits = async (id: string) =>
  (
    await env.q(
      "select action from gestion.audit_events where entity = 'recurringRound' and entity_id = $1 order by at, action",
      [id],
    )
  ).rows.map((r) => r.action as string);

beforeAll(async () => {
  env = await startDelivery();
  env.clock.now = MONDAY + 8 * HOUR;
  worker = new Db(env.testDb.url("fastgo_worker"), 2);
  logistics = await env.staff("logistics");
  agent = await env.staff("agent");
  accountant = await env.staff("accountant");
  holder = (await env.driver()).id;
}, 240_000);

afterAll(async () => {
  await worker?.close().catch(() => undefined);
  await env?.stop();
});

beforeEach(async () => {
  env.clock.now = MONDAY + 8 * HOUR;
  await env.q("update core.pricing_settings set auto_dispatch_lead_minutes = null");
  await env.q(
    `update core.orders set status = 'canceled' where status in ('received', 'confirmed', 'picked_up', 'in_transit')`,
  );
  await env.q("delete from core.round_stops");
  await env.q("delete from core.rounds");
  await env.q("delete from core.recurring_round_companies");
  await env.q("delete from core.recurring_rounds");
  await env.q("update core.driver_duty set on_duty = false");
});

describe("GES-09 A07: what a recurring round collects", () => {
  it("GES-09 DR07: the due list goes by weekday, merchant and slot day, and leaves out what cannot join", async () => {
    const shop = await merchant("Boutique Lac");
    const other = await merchant("Autre Boutique");
    const late = await order(shop, at(11), at(12));
    const early = await order(shop, at(10), at(12), 2);
    const open = await order(shop, at(11.5), null);
    await order(shop, at(7), at(9));
    await order(shop, at(10, 1), at(12, 1));
    await order(other);
    const taken = await order(shop);
    const res = await call(
      "POST",
      "/v1/rounds",
      logistics.cookie,
      { name: "Autre", start_at: at(9), stops: [pick(taken)] },
      randomUUID(),
    );
    expect(res.statusCode).toBe(201);
    const rr = await made([shop]);
    expect(rr).toMatchObject({
      weekdays: [1, 3],
      start_time: "09:00",
      average_parcels: null,
      revision: 1,
      merchants: [{ company_id: shop, name: "Boutique Lac" }],
    });
    const monday = await due();
    expect(monday.day).toBe(dayOf());
    expect(monday.items).toEqual([
      expect.objectContaining({
        recurring_round_id: rr.id,
        start_at: at(9),
        round_id: null,
        waiting_count: 3,
      }),
    ]);
    expect(dueIds(monday.items[0])).toEqual([early, late, open]);
    expect(monday.items[0].stops[0]).toMatchObject({
      leg: "pickup",
      state: "waiting",
      parcel_count: 2,
      window: { start_at: at(10), end_at: at(12) },
    });
    expect((await due(dayOf(1))).items).toEqual([]);
    expect((await due(dayOf(2))).items).toEqual([
      expect.objectContaining({ start_at: at(9, 2), waiting_count: 0, stops: [] }),
    ]);
    expect((await due(dayOf(-7))).items).toEqual([]);
    expect(
      (await call("GET", "/v1/recurring-rounds/due?day=2030-02-30", agent.cookie)).statusCode,
    ).toBe(400);
  });

  it("GES-09 R202: the day's round is made once; canceled, it can be made again; a later order joins with PUT", async () => {
    const shop = await merchant("Boutique Lac");
    const first = await order(shop);
    const rr = await made([shop]);
    const key = randomUUID();
    const res = await makeRound(rr.id, [first], at(9), key);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(201);
    contract("/v1/rounds", "post", 201, res.json());
    const round = res.json() as Json;
    expect(round.recurring_round_id).toBe(rr.id);
    expect((await makeRound(rr.id, [first], at(9), key)).json()).toEqual(round);
    const summaries = await call("GET", "/v1/rounds", agent.cookie);
    contract("/v1/rounds", "get", 200, summaries.json());
    expect(summaries.json().items[0].recurring_round_id).toBe(rr.id);
    const second = await order(shop);
    refused(await makeRound(rr.id, [second]), 409, "recurring_round_id", "alreadyMade");
    let item = (await due()).items[0];
    expect(item).toMatchObject({ round_id: round.id, waiting_count: 1 });
    expect(dueIds(item)).toEqual([second]);
    const joined = await call("PUT", `/v1/rounds/${round.id}`, logistics.cookie, {
      name: round.name,
      start_at: round.start_at,
      revision: round.revision,
      stops: [pick(first), pick(second)],
    });
    expect(joined.statusCode, JSON.stringify(joined.json())).toBe(200);
    expect(joined.json().recurring_round_id).toBe(rr.id);
    expect((await due()).items[0].waiting_count).toBe(0);
    expect((await call("DELETE", `/v1/rounds/${round.id}`, logistics.cookie)).statusCode).toBe(204);
    item = (await due()).items[0];
    expect(item).toMatchObject({ round_id: null, waiting_count: 2 });
    await madeRound(rr.id, [first, second]);
  });

  it("GES-09: of two calls at once, one makes the round and the other is alreadyMade", async () => {
    const shop = await merchant("Boutique Lac");
    const rr = await made([shop]);
    for (const days of [0, 2, 7]) {
      const [a, b] = [await order(shop), await order(shop)];
      const two = await Promise.all([
        makeRound(rr.id, [a], at(9, days)),
        makeRound(rr.id, [b], at(9, days)),
      ]);
      expect(two.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      refused(
        two.find((r) => r.statusCode === 409)!,
        409,
        "recurring_round_id",
        "alreadyMade",
      );
    }
  });

  it("GES-09: notDue for a day it does not fall on, an unknown one and a stopped one; a stop answers 204 again", async () => {
    const shop = await merchant("Boutique Lac");
    const a = await order(shop);
    const rr = await made([shop]);
    const notDue = (res: Res) => refused(res, 409, "recurring_round_id", "notDue");
    notDue(await makeRound(rr.id, [a], at(9, 1)));
    notDue(await makeRound(randomUUID(), [a]));
    const stop = () => call("DELETE", `/v1/recurring-rounds/${rr.id}`, logistics.cookie);
    expect((await stop()).statusCode).toBe(204);
    expect((await stop()).statusCode).toBe(204);
    notDue(await makeRound(rr.id, [a]));
    expect(await list()).toEqual([]);
    expect((await due()).items).toEqual([]);
    expect((await put(rr.id, { ...write([shop]), revision: 2 })).statusCode).toBe(404);
    const unknown = await call("DELETE", `/v1/recurring-rounds/${randomUUID()}`, logistics.cookie);
    expect(unknown.statusCode).toBe(404);
    expect(await audits(rr.id)).toEqual(["recurringRoundCreated", "recurringRoundStopped"]);
  });
});

describe("GES-09 A07 DR08: writing a recurring round", () => {
  it("GES-09: an old revision is refused; the same content is 200 whatever the revision", async () => {
    const [a, b] = [await merchant("B Boutique"), await merchant("A Boutique")];
    const rr = await made([a]);
    const change = write([a, b], { start_time: "14:30", weekdays: [5], revision: 1 });
    const res = await put(rr.id, change);
    expect(res.statusCode, JSON.stringify(res.json())).toBe(200);
    contract("/v1/recurring-rounds/{id}", "put", 200, res.json());
    expect(res.json()).toMatchObject({ revision: 2, start_time: "14:30", weekdays: [5] });
    expect((res.json().merchants as Json[]).map((m) => m.company_id)).toEqual([b, a]);
    const same = await put(rr.id, { ...change, company_ids: [b, a] });
    expect(same.statusCode).toBe(200);
    expect(same.json().revision).toBe(2);
    refused(
      await put(rr.id, { ...change, name: "Marsa" }),
      409,
      "recurring_round",
      "recurringRoundChanged",
    );
    expect(await audits(rr.id)).toEqual(["recurringRoundCreated", "recurringRoundUpdated"]);
    expect((await put(randomUUID(), change)).statusCode).toBe(404);
  });

  it("GES-09: a suspended, closed or unknown merchant is refused; one already there may stay when suspended", async () => {
    const [a, b, closed] = [
      await merchant("Boutique Une"),
      await merchant("Boutique Deux"),
      await merchant("Boutique Close"),
    ];
    await env.q("update core.companies set status = 'closed' where id = $1", [closed]);
    const rr = await made([a]);
    const suspend = (id: string) =>
      env.q(
        "update core.companies set suspended_at = now(), suspension_reason = 'Impayé' where id = $1",
        [id],
      );
    await suspend(b);
    for (const id of [b, closed, randomUUID()])
      refused(await create(write([a, id])), 422, "company_ids.1", "notAMerchant");
    refused(
      await put(rr.id, { ...write([a, b]), revision: 1 }),
      422,
      "company_ids.1",
      "notAMerchant",
    );
    refused(await create(write([a, a.toUpperCase()])), 400, "company_ids.1", "duplicate");
    expect((await create(write([a], { name: "   " }))).statusCode).toBe(400);
    expect((await create(write([a], { weekdays: [] }))).statusCode).toBe(400);
    const merchants = await call("GET", "/v1/recurring-rounds/merchants", logistics.cookie);
    contract("/v1/recurring-rounds/merchants", "get", 200, merchants.json());
    const ids = (merchants.json().items as Json[]).map((m) => m.company_id);
    expect(ids).toContain(a);
    expect(ids).not.toContain(b);
    expect(ids).not.toContain(closed);
    await suspend(a);
    const kept = await put(rr.id, { ...write([a], { start_time: "10:00" }), revision: 1 });
    expect(kept.statusCode, JSON.stringify(kept.json())).toBe(200);
    expect(await list()).toHaveLength(1);
  });

  it("GES-09 DR07 DR08: an agent reads and cannot write, an accountant is 403, no session 401", async () => {
    const shop = await merchant("Boutique Lac");
    const rr = await made([shop]);
    await list(agent.cookie);
    await due(undefined, agent.cookie);
    const writes = (cookie?: string) => [
      call("POST", "/v1/recurring-rounds", cookie, write([shop]), randomUUID()),
      call("PUT", `/v1/recurring-rounds/${rr.id}`, cookie, { ...write([shop]), revision: 1 }),
      call("DELETE", `/v1/recurring-rounds/${rr.id}`, cookie),
      call("GET", "/v1/recurring-rounds/merchants", cookie),
    ];
    const reads = (cookie?: string) => [
      call("GET", "/v1/recurring-rounds", cookie),
      call("GET", "/v1/recurring-rounds/due", cookie),
    ];
    for (const res of await Promise.all([...writes(agent.cookie), ...writes(accountant.cookie)]))
      expect(res.statusCode).toBe(403);
    for (const res of await Promise.all(reads(accountant.cookie))) expect(res.statusCode).toBe(403);
    for (const res of await Promise.all([...writes(), ...reads()]))
      expect(res.statusCode).toBe(401);
  });
});

describe("GES-09: the average and the hold", () => {
  it("GES-09: the round of a recurrence changes its time but not its day, and its day stays its own", async () => {
    const shop = await merchant("Boutique Lac");
    const id = await order(shop);
    const rr = await made([shop]);
    const round = await madeRound(rr.id, [id]);
    const move = (start_at: string) =>
      call("PUT", `/v1/rounds/${round.id}`, logistics.cookie, {
        name: "Lac",
        start_at,
        revision: 1,
        stops: [{ order_id: id, leg: "pickup" }],
      });
    const res = await move(at(9, 2));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.fields).toEqual([{ name: "start_at", reason: "recurringDay" }]);
    expect((await move(at(10))).statusCode).toBe(200);
    expect((await due()).items[0].round_id).toBe(round.id);
  });

  it("GES-09: an Express order and a slot that ends too soon after the start are not left to the round", async () => {
    const shop = await merchant("Boutique Lac");
    const express = await order(shop);
    await env.q("update core.orders set service = 'express' where id = $1", [express]);
    const short = await order(shop, at(8), at(9.25));
    const kept = await order(shop, at(8), at(9.5));
    await made([shop]);
    expect((await due()).items[0].stops.map((s: Json) => s.order_id)).toEqual([kept]);
    await env.q("update core.pricing_settings set auto_dispatch_lead_minutes = 600");
    expect(await queueItem(express)).toMatchObject({ auto_dispatch: "searching" });
    expect(await queueItem(short)).toMatchObject({ auto_dispatch: "searching" });
    expect(await queueItem(kept)).toMatchObject({ auto_dispatch: "recurring" });
  });

  it("GES-09: the average counts the parcels picked up by the rounds of the 30 days before today", async () => {
    const shop = await merchant("Boutique Lac");
    const rr = await made([shop], { weekdays: [1, 2, 3] });
    const d = await driver();
    for (const [days, n] of [
      [0, 2],
      [1, 5],
    ] as const) {
      env.clock.now = MONDAY + days * DAY + 8 * HOUR;
      await readyDriver(env.q, d.id, { seen: new Date(env.clock.now) });
      const id = await order(shop, at(10, days), at(12, days), n);
      await give(await madeRound(rr.id, [id], at(9, days)), d.id);
      const mission = (await missionOf(id))!.id as string;
      expect((await env.event(d, mission, { type: "arrived" })).statusCode).toBe(200);
      const barcodes = (
        await env.q("select barcode from core.parcels where order_id = $1", [id])
      ).rows.map((r) => r.barcode as string);
      const done = await env.event(d, mission, { type: "pickedUp", parcels: barcodes });
      expect(done.statusCode, JSON.stringify(done.json())).toBe(200);
    }
    // today's round is not counted yet
    expect((await list())[0]!.average_parcels).toBe(2);
    env.clock.now = MONDAY + 2 * DAY + 8 * HOUR;
    expect((await list())[0]!.average_parcels).toBe(4);
    expect((await due()).items[0].average_parcels).toBe(4);
    env.clock.now = MONDAY + 32 * DAY + 8 * HOUR;
    expect((await list())[0]!.average_parcels).toBeNull();
  });

  it("GES-09: automatic dispatch leaves the pickups to the recurring round until its start, others are offered", async () => {
    const shop = await merchant("Boutique Lac");
    const mine = await order(shop);
    const other = await order(await merchant("Autre Boutique"));
    await made([shop]);
    await env.q("update core.pricing_settings set auto_dispatch_lead_minutes = 600");
    await driver();
    await auto();
    expect(await missionOf(mine)).toBeUndefined();
    expect(await missionOf(other)).toMatchObject({ status: "proposed" });
    const item = await queueItem(mine);
    expect(item).toMatchObject({ auto_dispatch: "recurring", round: null });
    env.clock.now = MONDAY + 9 * HOUR + 60_000;
    // the first driver holds the other offer
    const free = await driver();
    await auto();
    expect(await missionOf(mine)).toMatchObject({ driver_id: free.id, status: "proposed" });
  });

  it("GES-09: a new order stays held while the day's round has no driver, and is offered once it has one", async () => {
    const shop = await merchant("Boutique Lac");
    const first = await order(shop);
    const rr = await made([shop]);
    const round = await madeRound(rr.id, [first]);
    const second = await order(shop);
    await env.q("update core.pricing_settings set auto_dispatch_lead_minutes = 600");
    const d = await driver();
    await auto();
    expect(await missionOf(second)).toBeUndefined();
    await give(round, d.id);
    await auto();
    expect(await missionOf(second)).toMatchObject({ status: "proposed" });
  });

  it("GES-09 R303: an offer without an answer goes to the next driver although a recurring round is due", async () => {
    const shop = await merchant("Boutique Lac");
    const id = await order(shop);
    await env.q("update core.pricing_settings set auto_dispatch_lead_minutes = 600");
    const one = await driver();
    await auto();
    expect(await missionOf(id)).toMatchObject({ driver_id: one.id, status: "proposed" });
    await made([shop]);
    env.clock.now += 5 * 60_000;
    await runOfferTimeouts(worker, () => new Date(env.clock.now));
    // nobody else yet: the queue does not say that it waits for the round
    expect(["searching", "nobody"]).toContain((await queueItem(id))!.auto_dispatch);
    const two = await driver();
    await runOfferTimeouts(worker, () => new Date(env.clock.now));
    await auto();
    const missions = await env.q(
      "select driver_id, status from core.missions where order_id = $1 order by offered_at",
      [id],
    );
    expect(missions.rows).toEqual([
      { driver_id: one.id, status: "expired" },
      { driver_id: two.id, status: "proposed" },
    ]);
  });
});
