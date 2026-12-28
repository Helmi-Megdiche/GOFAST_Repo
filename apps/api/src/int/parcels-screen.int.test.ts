/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { parse } from "yaml";
import {
  PARCEL_NEXT,
  formatKg,
  parcelNextStep,
  type OrderStatus,
  type ParcelStatus,
} from "@fastgo/domain";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Db } from "../db/index.ts";
import { bundledSpecPath } from "../http/spec.ts";
import { runWeightSms } from "../dispatch/weight-sms.ts";
import { runOfferTimeouts } from "../dispatch/offer-timeouts.ts";
import { type Env, type Res, ORIGIN, startDelivery } from "./driver-delivery-setup.ts";

// BOR6 (BO-08, BO-09, BO-06, DR07, DR09, DR10, R208, R501, R503, T18, #443): the parcels and returns screen (A08). Fake names, fake phones.

let env: Env;
let workerDb: Db;
beforeAll(async () => {
  env = await startDelivery();
  workerDb = new Db(env.url("fastgo_worker"), 2);
}, 240_000);
afterAll(async () => {
  await workerDb?.close();
  await env?.stop();
});

const spec = parse(readFileSync(bundledSpecPath(), "utf8")) as Record<string, any>;
const ajv = new Ajv2020({ strict: false, validateSchema: false });
const deref = (node: any): any =>
  typeof node.$ref === "string"
    ? deref(
        node.$ref
          .split("/")
          .slice(1)
          .reduce((n: any, k: string) => n[k], spec),
      )
    : node;
/** The 200 body against the contract's schema (RV-12). */
function inContract(path: string, method: "get" | "post" | "delete", body: unknown) {
  const validate = ajv.compile({
    ...deref(spec.paths[path][method].responses["200"]).content["application/json"].schema,
    components: spec.components,
  });
  expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
}

type S = { id: string; cookie: string };
type D = { id: string; bearer: string };
type Item = Record<string, any>;

const send = (
  method: "GET" | "POST" | "DELETE",
  s: S,
  url: string,
  payload?: unknown,
  key: string = randomUUID(),
): Promise<Res> =>
  env.app.inject({
    method,
    url,
    remoteAddress: "10.99.0.1",
    ...(payload === undefined ? {} : { payload: payload as object }),
    headers: { cookie: `session=${s.cookie}`, origin: ORIGIN, "idempotency-key": key },
  }) as unknown as Promise<Res>;
const ok = <T extends Res>(res: T, status = 200): T => {
  expect(res.statusCode, JSON.stringify(res.json())).toBe(status);
  return res;
};
const reasonsOf = (res: Res) => [
  res.statusCode,
  res.json().error?.fields?.[0]?.name,
  res.json().error?.fields?.[0]?.reason,
];
const rows = async (text: string, values: unknown[] = []) => (await env.q(text, values)).rows;
const receive = async (parcel: string, from = "taken", role = "logistics") =>
  send("POST", await env.staff(role), `/v1/parcels/${parcel}/depot`, { from });
const weigh = async (parcel: string, from: string, weight_g: number) =>
  send("POST", await env.staff("agent"), `/v1/parcels/${parcel}/weight`, { from, weight_g });
const detail = async (parcel: string) => {
  const body = ok(
    await send("GET", await env.staff("customer_service"), `/v1/parcels/${parcel}`),
  ).json() as Item;
  inContract("/v1/parcels/{id}", "get", body);
  return body;
};
const list = async (query: string) => {
  const res = await send("GET", await env.staff("customer_service"), `/v1/parcels?${query}`);
  if (res.statusCode === 200) inContract("/v1/parcels", "get", res.json());
  return res;
};
const unassign = async (mission: string, from: string, key?: string) =>
  send(
    "DELETE",
    await env.staff("logistics"),
    `/v1/dispatch/assignments?mission_id=${mission}&from=${from}`,
    undefined,
    key,
  );
const refuse = (d: D, m: string): Promise<Res> =>
  env.app.inject({
    method: "POST",
    url: `/v1/missions/${m}/refuse`,
    remoteAddress: "127.0.0.1",
    payload: { reason: "indisponible" },
    headers: { authorization: `Bearer ${d.bearer}` },
  }) as unknown as Promise<Res>;
const mission = (id: string) =>
  env.one("select status, end_reason from core.missions where id = $1", [id]);
const parcelRow = (id: string) =>
  env.one("select status, attempts, weight_measured_g, barcode from core.parcels where id = $1", [
    id,
  ]);
const orderRow = (id: string) =>
  env.one("select status, tracking_number from core.orders where id = $1", [id]);
const eventCount = async (order: string) =>
  (await env.one("select count(*)::int as n from core.status_events where order_id = $1", [order]))
    .n as number;
/** A pickup window on the order: the dispatch queue only shows orders that have one. */
const slotted = (order: string) =>
  env.q(
    `update core.orders set pickup_slot_start = '2026-11-20T08:00:00Z', pickup_slot_end = '2026-11-20T10:00:00Z' where id = $1`,
    [order],
  );
const waiting = async (order: string) =>
  (
    ok(await send("GET", await env.staff("logistics"), "/v1/dispatch/queue?limit=100")).json()
      .items as Item[]
  ).find((i) => i.order_id === order);
/** A picked up order with `n` parcels `taken` and its `proposed` delivery mission. */
async function offered(n = 1, o: Parameters<Env["delivery"]>[1] = {}) {
  const d = await env.driver();
  return { d, ...(await env.delivery(d.id, { n, ...o })) };
}
/** A new offer of the delivery, made now. */
const offerAgain = async (order: string, driver: string) =>
  (
    await env.one(
      "insert into core.missions (order_id, driver_id, kind, status, offered_at) values ($1, $2, 'delivery', 'proposed', $3) returning id",
      [order, driver, env.iso()],
    )
  ).id as string;
/** A delivery the driver failed: the parcels are `delivery_failed` (attempt 1), through the real routes. */
async function failed(n = 1, o: { merchant?: boolean } = {}) {
  const d = await env.driver();
  const m = await env.arrivedWithCodes(d, n, o);
  const entries = [];
  for (const parcel_id of m.parcels)
    entries.push({
      parcel_id,
      reason_code: "recipientAbsent",
      photo_id: await env.photo(d.id, m.mission),
      offline_failed_attempts: 0,
    });
  ok(await env.event(d, m.mission, { type: "deliveryFailed", parcels: entries }));
  return { d, ...m };
}
const pickupMission = async (order: string, driver: string, status: string) =>
  (
    await env.one(
      `insert into core.missions (order_id, driver_id, kind, status, offered_at, accepted_at, arrived_at)
       values ($1, $2, 'pickup', $3, now(), now(), case when $3::text = 'arrived' then now() end) returning id`,
      [order, driver, status],
    )
  ).id as string;
const claim = async (order: string, category: string, status = "open") => {
  const owner = (await env.one("select created_by from core.orders where id = $1", [order]))
    .created_by as string;
  return (
    await env.one(
      `insert into core.tickets (order_id, opened_by, category, status, closed_at, updated_at)
       values ($1, $2, $3, $4, case when $4::text = 'resolved' then now() end, now()) returning ref`,
      [order, owner, category, status],
    )
  ).ref as string;
};

describe("BO-08 DR10 the arrival at the depot (POST /v1/parcels/{id}/depot)", () => {
  it("BO-08 DR10 #443 R501: one of two parcels arrives; the order is in_transit, the offer is withdrawn and the order waits again", async () => {
    const { order, mission: m, parcels } = await offered(2);
    await slotted(order);
    await env.q("update core.missions set expires_at = $2 where id = $1", [m, env.iso(3_600_000)]);
    env.clock.now += 60_000;
    const at = env.iso();
    const staff = await env.staff("agent");
    const res = ok(await send("POST", staff, `/v1/parcels/${parcels[0]}/depot`, { from: "taken" }));
    inContract("/v1/parcels/{id}/depot", "post", res.json());
    expect(res.json()).toEqual({
      id: parcels[0],
      order_id: order,
      status: "at_depot",
      attempts: 0,
    });
    expect((await orderRow(order)).status).toBe("in_transit");
    expect((await parcelRow(parcels[1]!)).status).toBe("taken");
    expect(await mission(m)).toEqual({ status: "finished", end_reason: "withdrawn" });
    expect(
      await rows(
        "select from_status, to_status, actor_id from core.status_events where subject_type = 'mission' and subject_id = $1 and to_status = 'finished'",
        [m],
      ),
    ).toEqual([{ from_status: "proposed", to_status: "finished", actor_id: staff.id }]);
    expect(await waiting(order)).toMatchObject({
      leg: "delivery",
      parcel_count: 2,
      waiting_since: at,
      refusals: 0,
    });
    // a withdrawn offer is not a refusal and the worker does not offer it again
    expect((await rows("select * from core.delivery_refusals($1)", [order])).length).toBe(0);
    await runOfferTimeouts(workerDb, () => new Date(env.iso(7_200_000)));
    expect(
      (
        await rows("select id from core.missions where order_id = $1 and kind = 'delivery'", [
          order,
        ])
      ).length,
    ).toBe(1);
  });

  it("BO-08 DR10 the second parcel to arrive keeps an offer made after the first one", async () => {
    const { d, order, parcels } = await offered(2);
    ok(await receive(parcels[0]!));
    const again = await offerAgain(order, d.id);
    ok(await receive(parcels[1]!));
    expect(await mission(again)).toEqual({ status: "proposed", end_reason: null });
  });

  it("BO-08 DR10 the same when the first one left the depot again (sent back) before the second arrives", async () => {
    const { d, order, parcels } = await offered(2);
    ok(await receive(parcels[0]!));
    ok(
      await send("POST", await env.staff("agent"), `/v1/parcels/${parcels[0]}/return`, {
        from: "at_depot",
        reason: "Demande de l'expéditeur",
      }),
    );
    const again = await offerAgain(order, d.id);
    ok(await receive(parcels[1]!));
    expect(await mission(again)).toEqual({ status: "proposed", end_reason: null });
  });

  it("BO-08 DR10 an offer older than a lost parcel found again is withdrawn when the other arrives", async () => {
    const { mission: m, parcels } = await offered(2);
    env.clock.now += 60_000;
    const lost = ok(
      await send("POST", await env.staff("agent"), `/v1/parcels/${parcels[0]}/loss-declarations`, {
        from: "taken",
        reason: "Introuvable",
      }),
      201,
    ).json() as Item;
    ok(
      await send(
        "POST",
        await env.staff("operations"),
        `/v1/loss-declarations/${lost.id}/validate`,
        { from: "taken" },
      ),
    );
    ok(
      await send("POST", await env.staff("agent"), `/v1/parcels/${parcels[0]}/found`, {
        from: "lost",
      }),
    );
    expect((await mission(m)).status).toBe("proposed");
    ok(await receive(parcels[1]!));
    expect(await mission(m)).toEqual({ status: "finished", end_reason: "withdrawn" });
  });

  it("BO-08 RV-25 a replay answers 200 with no new event; a stale from, another state and an open pickup are refused and write nothing", async () => {
    const { d, order, parcels } = await offered(2);
    ok(await receive(parcels[0]!));
    const n = await eventCount(order);
    expect(ok(await receive(parcels[0]!)).json()).toMatchObject({ status: "at_depot" });
    expect(await eventCount(order)).toBe(n);
    expect(reasonsOf(await receive(parcels[1]!, "in_transit"))).toEqual([409, "from", "staleFrom"]);
    await env.q("update core.parcels set status = 'in_transit' where id = $1", [parcels[1]]);
    expect(reasonsOf(await receive(parcels[1]!, "in_transit"))).toEqual([
      409,
      "from",
      "notReceivable",
    ]);
    await env.q("update core.parcels set status = 'taken' where id = $1", [parcels[1]]);
    for (const status of ["accepted", "arrived"]) {
      const pickup = await pickupMission(order, d.id, status);
      expect(reasonsOf(await receive(parcels[1]!))).toEqual([409, "from", "pickupOpen"]);
      await env.q(
        "update core.missions set status = 'finished', finished_at = now() where id = $1",
        [pickup],
      );
    }
    expect((await parcelRow(parcels[1]!)).status).toBe("taken");
    expect((await receive(randomUUID())).statusCode).toBe(404);
  });

  it("BO-08 DR10 RV-22 the arrival and the driver's accept at the same time: exactly one wins", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const { d, order, mission: m, parcels } = await offered(1);
      const [depot, accept] = await Promise.all([receive(parcels[0]!), env.accept(d, m)]);
      const p = (await parcelRow(parcels[0]!)).status;
      if (depot.statusCode === 200) {
        expect(accept.statusCode, JSON.stringify(accept.json())).toBe(409);
        expect([p, (await mission(m)).status]).toEqual(["at_depot", "finished"]);
      } else {
        expect(accept.statusCode, JSON.stringify(accept.json())).toBe(200);
        expect(depot.statusCode, JSON.stringify(depot.json())).toBe(409);
        expect([p, (await mission(m)).status]).toEqual(["in_transit", "accepted"]);
      }
      expect((await orderRow(order)).status).toBe("in_transit");
      seen.add(p);
    }
    expect(seen.size).toBeGreaterThan(0);
  });
});

describe("#443 DR08 staff take back a delivery offer (DELETE /v1/dispatch/assignments)", () => {
  it("#443 proposed: withdrawn, the order keeps its state and waits again; replayed by key and by state", async () => {
    for (const orderStatus of ["picked_up", "in_transit"]) {
      const { order, mission: m } = await offered(1, { orderStatus });
      await slotted(order);
      expect(await waiting(order)).toBeUndefined();
      env.clock.now += 60_000;
      const at = env.iso();
      const key = randomUUID();
      const first = ok(await unassign(m, "proposed", key));
      expect(first.json()).toEqual({
        mission_id: m,
        order_id: order,
        status: "finished",
        end_reason: "withdrawn",
        order_status: orderStatus,
      });
      inContract("/v1/dispatch/assignments", "delete", first.json());
      expect((await orderRow(order)).status).toBe(orderStatus);
      // it waits since the offer was taken back, not since the pickup
      expect(await waiting(order)).toMatchObject({ leg: "delivery", waiting_since: at });
      const n = await eventCount(order);
      expect(ok(await unassign(m, "proposed", key)).json()).toEqual(first.json());
      expect(ok(await unassign(m, "proposed")).json()).toEqual(first.json());
      expect(await eventCount(order)).toBe(n);
    }
  });

  it("#443 accepted or arrived: 409 notUnassignable, nothing written", async () => {
    for (const status of ["accepted", "arrived"]) {
      const { mission: m, order } = await offered(1, {
        missionStatus: status,
        parcelStatus: "in_transit",
        orderStatus: "in_transit",
      });
      const n = await eventCount(order);
      expect(reasonsOf(await unassign(m, status))).toEqual([409, "mission", "notUnassignable"]);
      expect(await mission(m)).toMatchObject({ status, end_reason: null });
      expect(await eventCount(order)).toBe(n);
    }
  });

  it("#443 RV-22 against the driver's accept, and against a refusal: exactly one wins", async () => {
    for (let i = 0; i < 4; i++) {
      const a = await offered(1);
      const [taken, accept] = await Promise.all([
        unassign(a.mission, "proposed"),
        env.accept(a.d, a.mission),
      ]);
      expect([taken.statusCode, accept.statusCode].sort()).toEqual([200, 409]);
      expect((await mission(a.mission)).status).toBe(
        taken.statusCode === 200 ? "finished" : "accepted",
      );
      const r = await offered(1);
      const [back, no] = await Promise.all([
        unassign(r.mission, "proposed"),
        refuse(r.d, r.mission),
      ]);
      expect([back.statusCode, no.statusCode].filter((s) => s === 200).length).toBe(1);
      expect((await mission(r.mission)).status).toBe(
        back.statusCode === 200 ? "finished" : "refused",
      );
    }
  });
});

describe("#443 DR07 the offers nobody answered (GET /v1/dispatch/offers)", () => {
  it("#443 proposed and not over, oldest first, with a cursor", async () => {
    await env.q("update core.missions set status = 'expired' where status = 'proposed'");
    const made = [];
    for (let i = 0; i < 3; i++) made.push(await offered(1));
    for (const [i, o] of made.entries())
      await env.q("update core.missions set offered_at = $2, expires_at = $3 where id = $1", [
        o.mission,
        env.iso(-(10 - i) * 60_000),
        i === 0 ? null : env.iso(3_600_000),
      ]);
    const over = await offered(1);
    await env.q("update core.missions set expires_at = $2 where id = $1", [
      over.mission,
      env.iso(-1000),
    ]);
    const accepted = await offered(1);
    ok(await env.accept(accepted.d, accepted.mission));
    const staff = await env.staff("agent");
    const one = ok(await send("GET", staff, "/v1/dispatch/offers?limit=2")).json();
    expect(one.items.map((i: Item) => i.mission_id)).toEqual([made[0]!.mission, made[1]!.mission]);
    expect(one.items[0]).toEqual({
      automatic: false, // BO-15: the dispatcher made it
      mission_id: made[0]!.mission,
      order_id: made[0]!.order,
      tracking_number: (await orderRow(made[0]!.order)).tracking_number,
      kind: "delivery",
      driver_name: "Karim Ben Salah",
      offered_at: env.iso(-10 * 60_000),
      expires_at: null,
    });
    const two = ok(
      await send("GET", staff, `/v1/dispatch/offers?limit=2&cursor=${one.next_cursor}`),
    ).json();
    expect(two.items.map((i: Item) => i.mission_id)).toEqual([made[2]!.mission]);
    expect(two.next_cursor).toBeNull();
    inContract("/v1/dispatch/offers", "get", one);
    expect((await send("GET", staff, "/v1/dispatch/offers?cursor=abc")).statusCode).toBe(400);
  });
});

const close = (account: string) =>
  env.q(
    `update core.accounts set status = 'closed', closed_at = now(), full_name = null, phone_e164 = null, email = null,
            google_sub = null, password_hash = null, phone_verified_at = null where id = $1`,
    [account],
  );

describe("BO-08 R208 the measured weight (POST /v1/parcels/{id}/weight)", () => {
  const audit = (parcel: string) =>
    rows(
      "select details from gestion.audit_events where action = 'parcelWeighed' and entity_id = $1 order by at, id",
      [parcel],
    );
  const sms = (order: string) =>
    rows(
      "select payload from core.outbox where topic = 'sms.weight' and payload ->> 'order_id' = $1",
      [order],
    );

  it("BO-08 R208 stored with an audit row; the SMS row only over the tolerance; the same weight again writes nothing", async () => {
    const { order, parcels } = await offered(1);
    const p = parcels[0]!;
    expect(ok(await weigh(p, "taken", 1300)).json()).toEqual({
      id: p,
      order_id: order,
      weight_declared_g: 800,
      weight_measured_g: 1300,
      over_tolerance: false,
    });
    expect(await sms(order)).toEqual([]);
    inContract("/v1/parcels/{id}/weight", "post", ok(await weigh(p, "taken", 1300)).json());
    expect(ok(await weigh(p, "taken", 1301)).json().over_tolerance).toBe(true);
    expect((await audit(p)).map((a) => [a.details.before_g, a.details.after_g])).toEqual([
      [null, 1300],
      [1300, 1301],
    ]);
    expect(await sms(order)).toEqual([
      { payload: { order_id: order, parcel_id: p, measured_g: 1301, declared_g: 800 } },
    ]);
    // replay by state, whatever `from` says now
    expect(ok(await weigh(p, "at_depot", 1301)).json().weight_measured_g).toBe(1301);
    expect((await audit(p)).length).toBe(2);
    expect((await sms(order)).length).toBe(1);
  });

  it("BO-08 R208 RV-25 a stale from, a state that cannot be weighed and a final order are refused and write nothing", async () => {
    const { order, parcels } = await offered(1);
    const p = parcels[0]!;
    expect(reasonsOf(await weigh(p, "at_depot", 900))).toEqual([409, "from", "staleFrom"]);
    await env.q("update core.parcels set status = 'in_transit' where id = $1", [p]);
    expect(reasonsOf(await weigh(p, "in_transit", 900))).toEqual([409, "from", "notWeighable"]);
    await env.q("update core.parcels set status = 'at_depot' where id = $1", [p]);
    await env.q("update core.orders set status = 'lost' where id = $1", [order]);
    expect(reasonsOf(await weigh(p, "at_depot", 900))).toEqual([409, "from", "notWeighable"]);
    expect((await parcelRow(p)).weight_measured_g).toBeNull();
    expect(await audit(p)).toEqual([]);
    expect((await weigh(p, "at_depot", 0)).statusCode).toBe(400);
    expect((await weigh(randomUUID(), "taken", 900)).statusCode).toBe(404);
  });

  it("R208 R105 the worker sends the sender one SMS with both weights; nothing for a closed account", async () => {
    await env.q("update core.outbox set processed_at = now() where topic = 'sms.weight'");
    const a = await offered(1);
    ok(await weigh(a.parcels[0]!, "taken", 2500));
    const b = await offered(1);
    ok(await weigh(b.parcels[0]!, "taken", 2500));
    await close(
      (await env.one("select owner_account_id as id from core.orders where id = $1", [b.order]))
        .id as string,
    );
    const sent: [string, string][] = [];
    await runWeightSms(workerDb, {
      send: async (to: string, text: string) => void sent.push([to, text]),
    });
    const barcode = (await parcelRow(a.parcels[0]!)).barcode as string;
    expect(sent).toEqual([
      [
        "+21620555000",
        `Apex Delivery : le colis ${barcode} pèse ${formatKg(2500, "fr")} kg, au lieu de ${formatKg(800, "fr")} kg déclarés. Nous vous prévenons avant la facture.`,
      ],
    ]);
    expect(
      await rows("select 1 from core.outbox where topic = 'sms.weight' and processed_at is null"),
    ).toEqual([]);
  });
});

describe("R208 a corrected weight", () => {
  it("R208 a weight corrected before the SMS leaves sends nothing false: only the stored weight is told", async () => {
    await env.q("update core.outbox set processed_at = now() where topic = 'sms.weight'");
    const typo = await offered(1);
    ok(await weigh(typo.parcels[0]!, "taken", 25_000));
    ok(await weigh(typo.parcels[0]!, "taken", 800));
    const twice = await offered(1);
    ok(await weigh(twice.parcels[0]!, "taken", 25_000));
    ok(await weigh(twice.parcels[0]!, "taken", 2500));
    const sent: string[] = [];
    await runWeightSms(workerDb, {
      send: async (_to: string, text: string) => void sent.push(text),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`${formatKg(2500, "fr")} kg`);
  });
});

describe("BO-08 DR09 one parcel (GET /v1/parcels/{id})", () => {
  it("BO-08 DR09 R503 a failed parcel of a merchant order: the step, the deadline, the claim, the moves", async () => {
    const { d, order, parcels } = await failed(2, { merchant: true });
    const at = (
      await env.one("select occurred_at from core.mission_failures where parcel_id = $1", [
        parcels[0],
      ])
    ).occurred_at as Date;
    const ref = await claim(order, "loss");
    const got = await detail(parcels[0]!);
    expect(got).toMatchObject({
      parcel_id: parcels[0],
      order_id: order,
      order_status: "in_transit",
      status: "delivery_failed",
      position: 1,
      parcel_count: 2,
      attempts: 1,
      last_failure: { reason_code: "recipientAbsent", at: at.toISOString() },
      recipient_slot: null,
      sender_name: "Sami Expéditeur",
      recipient_name: "Leila Destinataire",
      next_action: "awaitRecipient",
      deadline_at: new Date(
        at.getTime() + 24 * 3_600_000, // the order's answer time (the setting's first value)
      ).toISOString(),
      claim_ref: ref,
      weight_declared_g: 800,
      weight_measured_g: null,
      weight_over_tolerance: false,
      loss_declaration: null,
      delivery_mission: null,
    });
    expect(got.return_fee_millimes).toBe(
      (
        await env.one(
          "select coalesce(o.return_fee_millimes, s.return_fee_millimes)::int as fee from core.orders o, core.pricing_settings s where o.id = $1",
          [order],
        )
      ).fee,
    );
    const last = got.moves.at(-1);
    expect(last).toMatchObject({
      from: "in_transit",
      to: "delivery_failed",
      actor_role: "driver",
      actor_name: "Karim Ben Salah",
      reason_code: "recipientAbsent",
    });
    expect(got.moves.map((m: Item) => m.at)).toEqual([...got.moves.map((m: Item) => m.at)].sort());
    await close(d.id);
    expect((await detail(parcels[0]!)).moves.at(-1)).toMatchObject({
      actor_role: "driver",
      actor_name: null,
    });
  });

  it("BO-08 DR09 the offer in progress, the open loss declaration and the measured weight; 404 and 403", async () => {
    const { mission: m, parcels } = await offered(1);
    ok(await weigh(parcels[0]!, "taken", 2000));
    const ops = await env.staff("operations");
    ok(
      await send("POST", ops, `/v1/parcels/${parcels[0]}/loss-declarations`, {
        from: "taken",
        reason: "Introuvable au dépôt",
      }),
      201,
    );
    expect(await detail(parcels[0]!)).toMatchObject({
      next_action: "validateLoss",
      deadline_at: null,
      weight_measured_g: 2000,
      weight_over_tolerance: true,
      loss_declaration: { declared_by: ops.id, validated_by: null },
      delivery_mission: { mission_id: m, status: "proposed", driver_name: "Karim Ben Salah" },
      last_failure: null,
    });
    expect((await send("GET", ops, `/v1/parcels/${randomUUID()}`)).statusCode).toBe(404);
    expect(
      (await send("GET", await env.staff("accountant"), `/v1/parcels/${parcels[0]}`)).statusCode,
    ).toBe(403);
  });
});

describe("BO-08 BO-09 DR09 the tabs and the search (GET /v1/parcels)", () => {
  const items = async (query: string) => ok(await list(query)).json().items as Item[];
  const counts = async () =>
    ok(await list("queue=returning&limit=1")).json().counts as Record<string, number>;
  async function every(query: string, limit: number) {
    const all: Item[] = [];
    let cursor: string | null = null;
    do {
      const page: Item = ok(
        await list(`${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`),
      ).json();
      expect(page.items.length).toBeLessThanOrEqual(limit);
      all.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);
    return all;
  }

  it("BO-08 T18 R501: the four tabs and their counts, soonest deadline first, stable over the pages", async () => {
    const before = await counts();
    env.clock.now += 3_600_000;
    const first = await failed(1); // awaitRecipient, oldest failure
    env.clock.now += 3_600_000;
    const second = await failed(1); // goes to the depot: newAttempt, failure + 48 h
    ok(
      await send("POST", await env.staff("operations"), `/v1/parcels/${second.parcels[0]}/retry`, {
        from: "delivery_failed",
      }),
    );
    env.clock.now += 3_600_000;
    const third = await failed(1); // no try left: decideReturn
    await env.q("update core.parcels set attempts = 2 where id = $1", [third.parcels[0]]);
    const taken = await offered(1); // at the depot, never failed: not undelivered, no deadline
    ok(await receive(taken.parcels[0]!));
    const damaged = await offered(2);
    await claim(damaged.order, "damage");
    const lossClaim = await offered(1);
    await claim(lossClaim.order, "loss");
    await claim(lossClaim.order, "damage", "resolved");
    const back = await offered(1, { parcelStatus: "returning", orderStatus: "in_transit" });

    const after = await counts();
    expect(Object.fromEntries(Object.entries(after).map(([k, v]) => [k, v - before[k]!]))).toEqual({
      undelivered: 3,
      returning: 1,
      at_depot: 2,
      lost_damaged: 2,
      agent_validation: 0,
      price_answer: 0,
      to_recover: 0,
    });
    const mine = new Set([first, second, third].map((x) => x.parcels[0]));
    for (const limit of [1, 2, 100]) {
      const all = await every("queue=undelivered", limit);
      expect(new Set(all.map((i) => i.parcel_id)).size).toBe(all.length);
      expect(all.length).toBe(after.undelivered);
      expect(
        all.filter((i) => mine.has(i.parcel_id)).map((i) => [i.parcel_id, i.next_action]),
      ).toEqual([
        [first.parcels[0], "awaitRecipient"],
        [second.parcels[0], "newAttempt"],
        [third.parcels[0], "decideReturn"],
      ]);
      const deadlines = all.map((i) => i.deadline_at ?? "9999");
      expect(deadlines).toEqual([...deadlines].sort());
    }
    const depot = await every("queue=at_depot", 1);
    expect(depot.map((i) => i.deadline_at === null)).toEqual(
      depot.map((i) => i.deadline_at === null).sort(),
    );
    expect(depot.length).toBe(after.at_depot);
    // no deadline comes last, newest order first
    expect(depot.find((i) => i.deadline_at === null)).toMatchObject({
      parcel_id: taken.parcels[0],
      deadline_at: null,
      next_action: "newAttempt",
    });
    const lost = await every("queue=lost_damaged", 1);
    expect(lost.map((i) => i.parcel_id)).toEqual(expect.arrayContaining(damaged.parcels));
    expect(lost.map((i) => i.parcel_id)).not.toContain(lossClaim.parcels[0]);
    expect(
      (await items("queue=returning&limit=100")).find((i) => i.parcel_id === back.parcels[0]),
    ).toMatchObject({
      next_action: "handBack",
      deadline_at: null,
      sender_name: "Sami Expéditeur",
    });
    // the state filter keeps its answer and carries the new fields
    const byStatus = await items("status=delivery_failed&limit=100");
    expect(byStatus.find((i) => i.parcel_id === first.parcels[0])).toMatchObject({
      next_action: "awaitRecipient",
      sender_name: "Sami Expéditeur",
      claim_ref: null,
      attempts: 1,
    });
    expect(ok(await list("status=delivery_failed")).json()).not.toHaveProperty("counts");
  });

  it("BO-08 RV-14 the tabs of every parcel state; the states in no tab are left out on purpose", async () => {
    // to_collect, taken and in_transit are with the sender or a driver, the others are over: a scan finds them (`q`).
    const TABS: Record<string, string[]> = {
      to_collect: [],
      taken: [],
      at_depot: ["at_depot"],
      in_transit: [],
      delivery_failed: ["undelivered"],
      returning: ["returning"],
      handed_over: [],
      returned: [],
      lost: ["lost_damaged"],
      canceled: [],
    };
    expect(Object.keys(TABS).sort()).toEqual(Object.keys(PARCEL_NEXT).sort());
    const { parcels } = await offered(1);
    for (const [status, tabs] of Object.entries(TABS)) {
      await env.q("update core.parcels set status = $2 where id = $1", [parcels[0], status]);
      const found = await rows("select tab from core.parcel_tab_members() where parcel_id = $1", [
        parcels[0],
      ]);
      expect(
        found.map((r) => r.tab),
        status,
      ).toEqual(tabs);
    }
    // R208 (RA9): with an open price, the parcels GOFAST holds are also in `price_answer`
    await env.q(
      `insert into core.order_weight_prices (order_id, status, base_total_millimes, base_lines, base_null_lines, previous_total_millimes,
         total_millimes, lines, null_lines, parcel_ids, asked_at)
       select p.order_id, 'pending', 0, '[]', '{}', 0, 0, '[]', '{}', array[p.id], now() from core.parcels p where p.id = $1`,
      [parcels[0]],
    );
    for (const [status, tabs] of Object.entries(TABS)) {
      await env.q("update core.parcels set status = $2 where id = $1", [parcels[0], status]);
      const held = ["taken", "at_depot", "delivery_failed"].includes(status);
      const found = await rows("select tab from core.parcel_tab_members() where parcel_id = $1", [
        parcels[0],
      ]);
      expect(
        found.map((r) => r.tab),
        status,
      ).toEqual(held ? [...tabs, "price_answer"] : tabs);
    }
  });

  it("BO-09 q: a barcode or a tracking number, with or without dashes, in any case; garbage gives an empty page", async () => {
    const { order, parcels } = await offered(3);
    const tracking = (await orderRow(order)).tracking_number as string; // FG-Dnnn-0000
    for (const [i, id] of parcels.entries())
      await env.q("update core.parcels set barcode = $2 where id = $1", [
        id,
        `${tracking}-${i + 1}`,
      ]);
    const bare = tracking.replace(/-/g, "").toLowerCase();
    for (const q of [
      `${tracking}-2`,
      `${bare}2`,
      ` ${tracking.toLowerCase().replace(/-/g, " ")}-2 `,
    ])
      expect(
        (await items(`q=${encodeURIComponent(q)}`)).map((i) => i.parcel_id),
        q,
      ).toEqual([parcels[1]]);
    expect((await every(`q=${bare}`, 1)).map((i) => i.parcel_id)).toEqual(parcels);
    for (const q of ["FG-7K4M", "zzz", `${tracking}-9`, "%00", "'%3B--", "%20"])
      expect(ok(await list(`q=${q}`)).json()).toEqual({ items: [], next_cursor: null });
  });

  it("BO-09 RV-22 exactly one of status, queue and q; a cursor of one mode is refused in another", async () => {
    for (const query of [
      "",
      "status=returning&queue=returning",
      "q=a&queue=returning",
      "status=lost&q=a",
    ]) {
      const res = await list(query);
      expect(reasonsOf(res), query).toEqual([400, "queue", "exactlyOne"]);
    }
    await offered(2, { parcelStatus: "returning", orderStatus: "in_transit" });
    const cursorOf = async (query: string) =>
      ok(await list(`${query}&limit=1`)).json().next_cursor as string;
    const byStatus = await cursorOf("status=returning");
    const byQueue = await cursorOf("queue=returning");
    for (const query of [
      `queue=returning&cursor=${byStatus}`,
      `status=returning&cursor=${byQueue}`,
      `queue=at_depot&cursor=${byQueue}`,
      `q=fgd0010000&cursor=${byQueue}`,
    ])
      expect(reasonsOf(await list(query)), query).toEqual([400, "cursor", "invalid"]);
  });
});

describe("BO-08 RV-02 the deadline has one rule", () => {
  it("BO-08 T18: core.parcel_next_step equals the domain's parcelNextStep over every case", async () => {
    const statuses: ParcelStatus[] = [
      "to_collect",
      "taken",
      "at_depot",
      "in_transit",
      "delivery_failed",
      "returning",
      "handed_over",
      "returned",
      "lost",
      "canceled",
    ];
    const orders: OrderStatus[] = [
      "received",
      "confirmed",
      "assigned",
      "pickup_failed",
      "picked_up",
      "in_transit",
      "delivered",
      "partially_delivered",
      "returned",
      "lost",
      "canceled",
    ];
    const cases: any[] = [];
    for (const status of statuses)
      for (const orderStatus of orders)
        for (const attempts of [0, 1, 2, 3])
          for (const lossOpen of [false, true])
            for (const failedAt of [null, "2027-03-10T09:00:00.000Z"])
              for (const slotStart of [null, "2027-03-11T07:00:00.000Z"])
                for (const price of [null, "pending", "refused"])
                  for (const attemptsMax of [1, 2, 3])
                    for (const toRecover of [false, true])
                      cases.push({
                        toRecover,
                        attemptsMax,
                        status,
                        orderStatus,
                        attempts,
                        lossOpen,
                        failedAt,
                        slotStart,
                        price,
                      });
    const answer = 24;
    const keep = 48;
    const got = await rows(
      `select n.action, n.deadline_at from jsonb_array_elements($1::jsonb) with ordinality as c(v, i)
        cross join lateral core.parcel_next_step(v ->> 'status', (v ->> 'attempts')::int, (v ->> 'lossOpen')::boolean, (v ->> 'failedAt')::timestamptz,
          (v ->> 'slotStart')::timestamptz, v ->> 'orderStatus', $2, $3, (v ->> 'attemptsMax')::int, v ->> 'price',
          (v ->> 'toRecover')::boolean) n order by c.i`,
      [JSON.stringify(cases), answer, keep],
    );
    expect(
      got.map((r) => ({ action: r.action, deadlineAt: r.deadline_at?.toISOString() ?? null })),
    ).toEqual(
      cases.map((c) =>
        parcelNextStep(c, { answerHours: answer, keepHours: keep, attemptsMax: c.attemptsMax }),
      ),
    );
  });

  it("DR09 the other definers and helpers are not open to the app login", async () => {
    const r = await env.one(
      `select has_function_privilege('fastgo_app', 'core.parcel_facts(uuid[])', 'execute') as facts,
              has_function_privilege('fastgo_app', 'core.parcel_tab_members()', 'execute') as members,
              has_function_privilege('fastgo_app', 'core.sms_weight_payload(uuid,uuid,integer)', 'execute') as sms`,
    );
    expect(r).toEqual({ facts: false, members: false, sms: false });
  });
});
